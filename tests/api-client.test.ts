/**
 * API client behaviour with a stubbed fetch (no network, no backend).
 * These are frontend unit tests; they do not prove the real API works.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ApiError, buildPath, buildQuery, createApiClient } from "../src/lib/api/client";
import { emitAuthEvent, onAuthEvent } from "../src/lib/api/auth-events";
import { checkoutKeyFor, forgetCheckoutKey, paystackOnly, safePaymentRedirect, shouldRotateIdempotencyKey } from "../src/lib/checkout";
import { safeNext } from "../src/lib/redirect";

type Call = { url: string; init: RequestInit };
const realFetch = globalThis.fetch;
let calls: Call[] = [];

function stub(...responses: (Response | Error | ((init: RequestInit) => Promise<Response>))[]) {
  calls = [];
  let i = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(i++, responses.length - 1)]!;
    if (r instanceof Error) throw r;
    if (typeof r === "function") return r(init);
    return r.clone();
  }) as typeof fetch;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const goodCart = { id: "c1", currency: "NGN", lines: [], itemCount: 0, discounts: [], totals: { subtotal: 0, discountTotal: 0, shippingTotal: null, taxTotal: 0, total: 0 }, notices: [], updatedAt: "2026-10-28T00:00:00Z" };

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("requests", () => {
  it("builds the URL from the contract, encodes params and drops empty query values", async () => {
    stub(json(200, goodCart));
    const api = createApiClient("https://api.example.test/v1");
    await api.call("getCart", { params: { cartId: "a/b c" } });
    assert.equal(calls[0]!.url, "https://api.example.test/v1/carts/a%2Fb%20c");
    assert.equal(calls[0]!.init.method, "GET");
    assert.equal(calls[0]!.init.credentials, "include", "session cookies are sent to the API");
    assert.equal(buildQuery({ q: "wave", page: 2, empty: "", none: undefined }), "?q=wave&page=2");
    assert.throws(() => buildPath("/orders/:number", {}), /Missing path parameter/);
  });

  it("sends JSON bodies with the contract method", async () => {
    stub(json(200, goodCart));
    await createApiClient("https://x.test").call("applyDiscount", { params: { cartId: "c1" }, body: { code: "WELCOME10" } });
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.body, JSON.stringify({ code: "WELCOME10" }));
    assert.equal((calls[0]!.init.headers as Record<string, string>)["Content-Type"], "application/json");
  });
});

describe("errors", () => {
  it("turns the backend error envelope into ApiError with fields", async () => {
    stub(json(422, { error: { code: "validation_failed", message: "Check the highlighted fields.", fields: { phone: "Enter a Nigerian mobile number." } } }));
    await assert.rejects(createApiClient("https://x.test").call("placeOrder", { body: {} as never }), (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 422);
      assert.equal(e.code, "validation_failed");
      assert.equal(e.fields?.phone, "Enter a Nigerian mobile number.");
      return true;
    });
  });

  it("reports 501 as unavailable, not as success", async () => {
    stub(json(501, { error: { code: "not_implemented", message: "This contract endpoint is not enabled yet" } }));
    await assert.rejects(createApiClient("https://x.test").call("listCustomerOrders"), (e: unknown) => e instanceof ApiError && e.status === 501 && e.isUnavailable);
  });

  it("rejects non-JSON responses", async () => {
    stub(new Response("<html>Bad gateway</html>", { status: 200 }));
    await assert.rejects(createApiClient("https://x.test").call("getCart", { params: { cartId: "c1" } }), (e: unknown) => e instanceof ApiError && e.code === "invalid_response");
  });

  it("rejects a response whose shape doesn't match the contract", async () => {
    stub(json(200, { links: [] }));
    await assert.rejects(createApiClient("https://x.test").call("getNavigation"), (e: unknown) => e instanceof ApiError && e.code === "contract_mismatch" && /main/.test(e.fields?._contract ?? ""));
  });

  it("times out instead of hanging", async () => {
    stub((init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))));
    await assert.rejects(createApiClient("https://x.test", { timeoutMs: 30, retries: 0 }).call("getCart", { params: { cartId: "c1" } }), (e: unknown) => e instanceof ApiError && e.code === "timeout" && e.status === 0);
  });
});

describe("retries", () => {
  it("retries a GET once after a network error", async () => {
    stub(new TypeError("fetch failed"), json(200, goodCart));
    const cart = await createApiClient("https://x.test").call("getCart", { params: { cartId: "c1" } });
    assert.equal(cart.id, "c1");
    assert.equal(calls.length, 2);
  });

  it("never retries a mutation automatically", async () => {
    stub(new TypeError("fetch failed"), json(200, {}));
    await assert.rejects(createApiClient("https://x.test").call("placeOrder", { body: {} as never }), (e: unknown) => e instanceof ApiError && e.code === "network_error");
    assert.equal(calls.length, 1, "a checkout is sent once; the idempotency key covers manual retries");
  });

  it("does not retry 4xx", async () => {
    stub(json(404, { error: { code: "cart_not_found", message: "Cart not found." } }), json(200, goodCart));
    await assert.rejects(createApiClient("https://x.test").call("getCart", { params: { cartId: "gone" } }), (e: unknown) => e instanceof ApiError && e.isNotFound);
    assert.equal(calls.length, 1);
  });
});

describe("authentication", () => {
  it("reports 401 and 403 from authenticated endpoints with their scope", async () => {
    const seen: string[] = [];
    stub(json(401, { error: { code: "unauthorized", message: "Sign in again." } }));
    const api = createApiClient("https://x.test", { onAuthError: (e) => seen.push(`${e.scope}:${e.status}:${e.endpoint}`) });
    await assert.rejects(api.call("adminListOrders", { query: {} }));
    stub(json(403, { error: { code: "forbidden", message: "Not allowed." } }));
    await assert.rejects(api.call("listAddresses"));
    assert.deepEqual(seen, ["admin:401:adminListOrders", "customer:403:listAddresses"]);
  });

  it("does not treat a failed public login as an expired session", async () => {
    const seen: unknown[] = [];
    stub(json(401, { error: { code: "invalid_credentials", message: "Email or password is wrong." } }));
    await assert.rejects(createApiClient("https://x.test", { onAuthError: (e) => seen.push(e) }).call("adminLogin", { body: { email: "a@b.c", password: "x" } }));
    assert.equal(seen.length, 0);
  });

  it("broadcasts auth events to listeners", () => {
    const got: string[] = [];
    const off = onAuthEvent((e) => got.push(e.scope));
    emitAuthEvent({ status: 401, scope: "admin", endpoint: "adminDashboard" });
    off();
    emitAuthEvent({ status: 401, scope: "admin", endpoint: "adminDashboard" });
    assert.deepEqual(got, ["admin"]);
  });

  it("only allows same-site post-login redirects", () => {
    assert.equal(safeNext("/admin/orders?status=open", "/admin", "/admin"), "/admin/orders?status=open");
    assert.equal(safeNext("%2Fadmin%2Fproducts", "/admin", "/admin"), "/admin/products");
    for (const bad of ["https://evil.test/admin", "//evil.test", "/\\evil.test", "/admin-evil", "/javascript:alert(1)", "/admin/login?next=/admin", null, "%E0%A4%A"]) {
      assert.equal(safeNext(bad, "/admin", "/admin"), "/admin", String(bad));
    }
    assert.equal(safeNext("/checkout", "/", ""), "/checkout");
    assert.equal(safeNext("//evil.test/checkout", "/", ""), "");
  });
});

describe("checkout safety", () => {
  it("only follows https payment redirects", () => {
    assert.equal(safePaymentRedirect("https://checkout.paystack.com/abc"), "https://checkout.paystack.com/abc");
    assert.equal(safePaymentRedirect("http://checkout.paystack.com/abc"), null);
    assert.equal(safePaymentRedirect("javascript:alert(1)"), null);
    assert.equal(safePaymentRedirect(null), null);
    assert.equal(safePaymentRedirect("https://evil.example/paystack.com"), null, "only Paystack's own host");
    assert.equal(safePaymentRedirect("https://checkout.paystack.com.evil.example/x"), null);
    assert.equal(safePaymentRedirect("https://user:pw@checkout.paystack.com/x"), null);
    assert.equal(safePaymentRedirect("https://checkout.flutterwave.com/x"), null, "Paystack is the only provider");
  });

  it("offers Paystack as the only way to pay at checkout", () => {
    const all = {
      methods: [
        { method: "bank_transfer" as const, label: "Bank transfer", description: "" },
        { method: "paystack" as const, label: "Paystack", description: "" },
        { method: "pay_on_delivery" as const, label: "Pay on delivery", description: "" },
      ],
    };
    const r = paystackOnly(all);
    assert.equal(r.methods.length, 1);
    assert.equal(r.methods[0]!.method, "paystack");
    assert.deepEqual(paystackOnly({ methods: [{ method: "flutterwave", label: "F", description: "" }] }).methods, []);
    assert.deepEqual(paystackOnly({ methods: [] }).methods, []);
  });

  it("keeps the idempotency key for retryable failures and replaces it after a definite rejection", () => {
    assert.equal(shouldRotateIdempotencyKey(new ApiError(0, "network_error", "x")), false, "the order may exist: retry with the same key");
    assert.equal(shouldRotateIdempotencyKey(new ApiError(502, "http_error", "x")), false);
    assert.equal(shouldRotateIdempotencyKey(new ApiError(429, "rate_limited", "x")), false);
    assert.equal(shouldRotateIdempotencyKey(new ApiError(409, "cart_changed", "x")), true);
    assert.equal(shouldRotateIdempotencyKey(new ApiError(422, "validation_failed", "x")), true);
    assert.equal(shouldRotateIdempotencyKey(new ApiError(409, "idempotency_in_progress", "x")), false, "the first request is still creating the order");
  });

  it("keeps one checkout key per bag across reloads, and starts fresh after it is forgotten", () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    let n = 0;
    const make = () => `k${++n}`;
    assert.equal(checkoutKeyFor("cart1", make, store), "k1");
    assert.equal(checkoutKeyFor("cart1", make, store), "k1", "a reload reuses the same key");
    assert.equal(checkoutKeyFor("cart2", make, store), "k2", "a different bag gets its own key");
    forgetCheckoutKey(store);
    assert.equal(checkoutKeyFor("cart2", make, store), "k3");
    m.set("qp.checkoutKey", "not json");
    assert.equal(checkoutKeyFor("cart2", make, store), "k4", "a damaged entry is replaced");
    assert.equal(checkoutKeyFor("cart9", make, null), "k5", "works without storage");
  });
});

describe("review response checks", () => {
  // Imported lazily so the module list at the top stays focused on the client.
  const load = () => import("../src/lib/api/validate");
  const review = { id: "r1", productId: "p1", productTitle: "Wig", author: "A", rating: 5, title: "", body: "Lovely hair", verifiedPurchase: false, status: "approved", reply: null, rejectionReason: null, createdAt: "2026-10-01T00:00:00Z", moderatedAt: null };

  it("accepts a review page with or without a summary", async () => {
    const { validateResponse } = await load();
    const page = { items: [review], page: 1, pageSize: 6, total: 1, totalPages: 1 };
    assert.equal(validateResponse("listProductReviews", page), null);
    assert.equal(validateResponse("listProductReviews", { ...page, summary: { average: 5, count: 1, distribution: { "5": 1 } } }), null);
  });

  it("refuses review statuses the storefront can't explain to customers", async () => {
    const { validateResponse } = await load();
    assert.match(validateResponse("createProductReview", { id: "r1", status: "published", createdAt: "2026-10-01T00:00:00Z" }) ?? "", /status/);
    assert.match(validateResponse("listCustomerReviews", [{ ...review, status: "hidden" }]) ?? "", /status/);
    assert.equal(validateResponse("createProductReview", { id: "r1", status: "pending", createdAt: "2026-10-01T00:00:00Z" }), null);
  });
});

describe("settings adapter", () => {
  it("maps the production settings format onto the contract, owner contact details as fallback", async () => {
    const { normalizeSettings } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    // Exact response from GET https://api.queenluxuryhair.store/v1/store/settings on 29 Oct 2026.
    const prod = { name: "Queen Luxury Hair", address: "Ijoka, beside Ibiyemi Building Material, Ilesha, Osun State, Nigeria", currency: "NGN", timezone: "Africa/Lagos", phone: null, whatsapp: null, email: null, hours: [], socials: {} };
    assert.match(validateResponse("getStoreSettings", prod) ?? "", /tagline/);
    const s = normalizeSettings(prod) as Record<string, unknown>;
    assert.equal(validateResponse("getStoreSettings", s), null);
    assert.equal(s.name, "Queen Luxury Hair");
    assert.equal(s.address, prod.address);
    // Empty contact fields fall back to the details the owner gave us (admin values win).
    assert.equal(s.contactEmail, "omoboladefadipe@gmail.com");
    assert.equal(s.phone, "09019844327");
    assert.equal(s.whatsapp, "2349019844327");
    assert.equal(s.openingHours, null);
    assert.deepEqual(s.social, { instagram: "https://www.instagram.com/queenluxuryhair001/", tiktok: "https://www.tiktok.com/@queenpalace234", facebook: null });
  });

  it("leaves contract-shaped settings values intact", async () => {
    const { normalizeSettings } = await import("../src/lib/api/normalize");
    const s = normalizeSettings({ name: "X", tagline: "T", contactEmail: "a@b.co", hours: ["Mon–Sat 9 to 6"], socials: { instagram: "https://instagram.com/x" } }) as Record<string, unknown>;
    assert.equal(s.tagline, "T");
    assert.equal(s.contactEmail, "a@b.co");
    assert.equal(s.openingHours, "Mon–Sat 9 to 6");
    assert.deepEqual(s.social, { instagram: "https://instagram.com/x", tiktok: "https://www.tiktok.com/@queenpalace234", facebook: null });
  });
});

describe("auth error and session parsing", () => {
  it("classifies a non-JSON 401 by status, not as a malformed response", async () => {
    stub(new Response("Unauthorized", { status: 401, headers: { "content-type": "text/plain" } }));
    await assert.rejects(createApiClient("https://x.test").call("adminLogin", { body: { email: "a@b.co", password: "x" } }), (e: unknown) => e instanceof ApiError && e.status === 401 && e.code === "unauthenticated");
  });

  it("reads Fastify's default error format", async () => {
    stub(json(401, { statusCode: 401, error: "Unauthorized", message: "Invalid credentials" }));
    await assert.rejects(createApiClient("https://x.test").call("adminLogin", { body: { email: "a@b.co", password: "x" } }), (e: unknown) => e instanceof ApiError && e.status === 401 && e.message === "Invalid credentials");
  });

  it("adapts a user-shaped owner session and keeps backend permissions when given", async () => {
    const { normalizeAdminSession } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const owner = normalizeAdminSession({ user: { id: 1, email: "owner@x.co", firstName: "Ada", lastName: "O", role: "owner" } }) as { permissions: string[]; staff: { name: string } };
    assert.equal(validateResponse("adminSession", owner), null);
    assert.equal(owner.staff.name, "Ada O");
    assert.ok(owner.permissions.includes("products:write"));
    const limited = normalizeAdminSession({ session: { user: { id: "s1", email: "f@x.co", role: { id: "r2", name: "Fulfilment", permissions: ["orders:read", "made:up"] } } } }) as { permissions: string[] };
    assert.deepEqual(limited.permissions, ["orders:read"]);
  });

  it("does not invent permissions for a non-owner role without any", async () => {
    const { normalizeAdminSession } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const raw = { user: { id: 2, email: "m@x.co", role: "manager" } };
    assert.notEqual(validateResponse("adminSession", normalizeAdminSession(raw)), null);
  });
});

describe("cart adapter", () => {
  it("maps the production cart (flat totals) onto the contract", async () => {
    const { normalizeCart } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    // Exact POST /v1/carts response, 29 Oct 2026.
    const prod = { id: "bcb80f46", lines: [], subtotal: 0, discountTotal: 0, shippingTotal: 0, total: 0, currency: "NGN" };
    assert.match(validateResponse("createCart", prod) ?? "", /itemCount|discounts|totals/);
    const c = normalizeCart(prod) as { itemCount: number; totals: { total: number } };
    assert.equal(validateResponse("createCart", c), null);
    assert.equal(c.itemCount, 0);
    assert.equal(c.totals.total, 0);
    const withLines = normalizeCart({ ...prod, lines: [{ quantity: 2 }, { quantity: 1 }], subtotal: 30000, total: 30000 }) as { itemCount: number; totals: { subtotal: number } };
    assert.equal(withLines.itemCount, 3);
    assert.equal(withLines.totals.subtotal, 30000);
  });
});

describe("admin response checks", () => {
  it("rejects a dashboard without the arrays the page renders, instead of letting it crash", async () => {
    const { validateResponse } = await import("../src/lib/api/validate");
    assert.match(validateResponse("adminDashboard", { revenue: 0, orders: 0 }) ?? "", /dashboard\./);
    const ok = { periodDays: 30, revenue: 0, revenueChangePct: null, orders: 0, averageOrderValue: 0, awaitingPayment: 0, awaitingFulfillment: 0, newInquiries: 0, pendingReviews: 0, revenueSeries: [], lowStock: [], recentOrders: [], topProducts: [] };
    assert.equal(validateResponse("adminDashboard", ok), null);
    assert.match(validateResponse("adminListProducts", []) ?? "", /products/);
  });
});

describe("admin permissions from the backend", () => {
  it("reads permissions from the role even when the top-level list is empty", async () => {
    const { normalizeAdminSession } = await import("../src/lib/api/normalize");
    const s = normalizeAdminSession({ user: { id: 1, email: "o@x.co" }, permissions: [], role: { id: "owner", name: "Owner", permissions: ["dashboard:read", "products:write"] } }) as { permissions: string[] };
    assert.deepEqual(s.permissions, ["dashboard:read", "products:write"]);
  });

  it("canonicalises spelling and explicit wildcards without widening other grants", async () => {
    const { canonicalPermissions } = await import("../src/lib/api/normalize");
    const { PERMISSIONS } = await import("../src/lib/types");
    assert.deepEqual(canonicalPermissions(["DASHBOARD_READ", "orders.read", "read:analytics"]), ["dashboard:read", "orders:read", "analytics:read"]);
    assert.deepEqual(canonicalPermissions(["*"]), [...PERMISSIONS]);
    assert.deepEqual(canonicalPermissions(["products:*"]), ["products:read", "products:write"]);
    assert.deepEqual(canonicalPermissions(["made:up", "dashboard"]), []);
  });

  it("keeps an explicitly empty owner list empty (the backend decides), and limited roles limited", async () => {
    const { normalizeAdminSession } = await import("../src/lib/api/normalize");
    const owner = normalizeAdminSession({ user: { id: 1, email: "o@x.co", role: "owner" }, permissions: [] }) as { permissions: string[]; receivedPermissions: string[] };
    assert.deepEqual(owner.permissions, []);
    assert.deepEqual(owner.receivedPermissions, []);
    const fulfil = normalizeAdminSession({ staff: { id: "s", name: "F", email: "f@x.co", roleId: "r" }, role: { id: "r", name: "Fulfilment", permissions: ["orders:read", "orders:write"] }, permissions: ["orders:read", "orders:write"] }) as { permissions: string[] };
    assert.deepEqual(fulfil.permissions, ["orders:read", "orders:write"]);
  });
});

describe("production backend compatibility", () => {
  it("makes a valid handle from the title when the handle is empty", async () => {
    const { handleFor, slugify } = await import("../src/lib/slug");
    assert.equal(handleFor("", "Bone Straight 26\" — Double Drawn"), "bone-straight-26-double-drawn");
    assert.equal(handleFor("  My-Handle ", "ignored"), "my-handle");
    assert.match(slugify("Crème brûlée wig"), /^[a-z0-9-]+$/);
  });

  it("maps per-product inventory rows onto the inventory screen's format", async () => {
    const { normalizeInventoryList } = await import("../src/lib/api/normalize");
    const rows = normalizeInventoryList([{ productId: "p1", handle: "h", title: "Wig", sku: "S1", available: 3 }]) as Array<Record<string, unknown>>;
    assert.equal(rows[0]!.productTitle, "Wig");
    assert.equal(rows[0]!.variantId, "p1");
    assert.equal(rows[0]!.availability, "low_stock");
  });
});

describe("product cards from the production API", () => {
  // Shape of GET /v1/products items on 30 Oct 2026 (full products, not cards).
  const product = { id: "p1", handle: "futura-wigs", title: "Futura Wigs", subtitle: "", description: "", status: "published", collectionIds: [], media: [{ id: "m1", url: "https://api.queenluxuryhair.store/v1/media/m1", alt: "Wig", width: 800, height: 1000, mimeType: "image/webp", tags: [], createdAt: "2026-10-30T00:00:00Z" }], options: [], variants: [{ id: "v1" }], priceRange: { min: 5000000, max: 5000000 }, compareAtPriceRange: { min: 6000000, max: 6000000 }, availability: "in_stock", productTypeId: null, attributes: {}, video: null, tags: [], rating: { average: 0, count: 0 }, featured: false, seo: {}, createdAt: "", updatedAt: "" };

  it("turns listing products into cards the grid can render", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const raw = { items: [product], page: 1, pageSize: 8, total: 1, totalPages: 1, facets: [], priceBounds: { min: 0, max: 0 } };
    assert.match(validateResponse("listProducts", raw) ?? "", /badges/);
    const listing = normalizeResponse("listProducts", raw) as { items: Array<{ image: { id: string } | null; badges: string[]; hoverImage: unknown }> };
    assert.equal(validateResponse("listProducts", listing), null);
    assert.equal(listing.items[0]!.image?.id, "m1");
    assert.equal(listing.items[0]!.hoverImage, null);
    assert.deepEqual(listing.items[0]!.badges, ["Sale"]);
  });

  it("marks sold-out products and adapts search and collection listings too", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const sold = { ...product, availability: "out_of_stock", compareAtPriceRange: null };
    const search = normalizeResponse("search", { query: "w", products: { items: [sold], page: 1, pageSize: 1, total: 1, totalPages: 1, facets: [], priceBounds: { min: 0, max: 0 } }, collections: [], suggestions: [] }) as { products: { items: Array<{ badges: string[] }> } };
    assert.deepEqual(search.products.items[0]!.badges, ["Sold out"]);
    const col = normalizeResponse("getCollection", { collection: {}, listing: { items: [product], page: 1, pageSize: 1, total: 1, totalPages: 1, facets: [], priceBounds: { min: 0, max: 0 } } }) as { listing: { items: Array<{ badges: unknown }> } };
    assert.ok(Array.isArray(col.listing.items[0]!.badges));
  });
});

describe("hardening against unsafe API content", () => {
  it("only allows safe link targets from menus, homepage and the announcement", async () => {
    const { safeHref, normalizeResponse, normalizeSettings } = await import("../src/lib/api/normalize");
    for (const ok of ["/collections", "/collections?x=1", "#faq", "https://wa.me/234", "mailto:a@b.co", "tel:+234"]) assert.equal(safeHref(ok), ok);
    for (const bad of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "data:text/html,x", "//evil.example", "/\\\\evil.example", "vbscript:x"]) assert.equal(safeHref(bad), "/");
    const nav = normalizeResponse("getNavigation", { main: [{ id: "1", label: "x", href: "javascript:alert(1)", children: [{ id: "2", label: "y", href: "/ok" }] }], footer: [] }) as { main: Array<{ href: string; children: Array<{ href: string }> }> };
    assert.equal(nav.main[0]!.href, "/");
    assert.equal(nav.main[0]!.children[0]!.href, "/ok");
    const s = normalizeSettings({ name: "Q", announcement: { enabled: true, message: "Hi", href: "javascript:alert(1)" } }) as { announcement: { href: string } };
    assert.equal(s.announcement.href, "/");
  });

  it("never writes an unknown theme value into the inline theme script", async () => {
    const { themeScript } = await import("../src/lib/theme");
    const out = themeScript('"</script><script>alert(1)</script>' as never);
    assert.ok(!out.includes("</script>"));
    assert.ok(out.includes('"system"'));
  });
});

describe("admin adapters for the production API", () => {
  it("unwraps the paged reviews list and the moderated review", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const r = { id: "r1", productId: "p1", productTitle: "Wig", author: "A", rating: 5, title: "", body: "Lovely hair", verifiedPurchase: false, status: "pending", reply: null, rejectionReason: null, createdAt: "2026-10-30T00:00:00Z", moderatedAt: null };
    const list = normalizeResponse("adminListReviews", { items: [r], page: 1, pageSize: 1, total: 1, totalPages: 1 });
    assert.ok(Array.isArray(list));
    assert.equal(validateResponse("adminListReviews", list), null);
    assert.equal((normalizeResponse("adminModerateReview", { review: { ...r, status: "approved" } }) as { status: string }).status, "approved");
  });

  it("maps { order } with items into an order the detail page can show, without inventing details", async () => {
    const { normalizeAdminOrder } = await import("../src/lib/api/normalize");
    const o = normalizeAdminOrder({ order: { id: "o1", number: "QLH-1", status: "open", paymentStatus: "paid", fulfillmentStatus: "unfulfilled", paymentMethod: "pay_on_delivery", email: "c@x.co", totals: { subtotal: 100, discountTotal: 0, shippingTotal: 0, total: 100, currency: "NGN" }, items: [{ productId: "p1", title: "Wig", quantity: 2, unitPrice: 50 }], itemCount: 2, createdAt: "" } }) as { lines: Array<{ lineTotal: number; title: string }>; contact: { email: string; phone: string }; shippingAddress: { line1: string }; timeline: unknown[] };
    assert.equal(o.lines[0]!.lineTotal, 100);
    assert.equal(o.contact.email, "c@x.co");
    assert.equal(o.contact.phone, "");
    assert.equal(o.shippingAddress.line1, "");
    assert.deepEqual(o.timeline, []);
  });

  it("renames dashboard low-stock fields", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const d = normalizeResponse("adminDashboard", { lowStock: [{ variant_id: "v", product_id: "p", product_title: "Wig", variant_title: "Default", sku: "S", available: "2" }] }) as { lowStock: Array<{ productTitle: string; available: number }> };
    assert.equal(d.lowStock[0]!.productTitle, "Wig");
    assert.equal(d.lowStock[0]!.available, 2);
  });
});

describe("Paystack public key check", () => {
  it("accepts the right public key for the chosen mode and refuses secret keys", async () => {
    const { paystackKeyProblem } = await import("../src/lib/paystack");
    assert.equal(paystackKeyProblem("pk_live_abc123", "live", true), null);
    assert.equal(paystackKeyProblem("pk_test_abc123", "test", true), null);
    assert.equal(paystackKeyProblem("", "test", false), null, "nothing to check while switched off");
    assert.match(paystackKeyProblem("sk_live_abc123", "live", true)!, /SECRET key/);
    assert.match(paystackKeyProblem("sk_test_abc", "test", false)!, /SECRET key/, "secret keys are refused even when switched off");
    assert.match(paystackKeyProblem("pk_test_abc", "live", true)!, /test key/);
    assert.match(paystackKeyProblem("pk_live_abc", "test", true)!, /live key/);
    assert.match(paystackKeyProblem("hello", "live", true)!, /doesn't look like/);
    assert.match(paystackKeyProblem("", "live", true)!, /Paste/);
  });
});

describe("line item size names", () => {
  it("hides 'Default' and a size name that just repeats the product name", async () => {
    const { variantLabel } = await import("../src/lib/format");
    assert.equal(variantLabel({ productTitle: "Futura Wigs", variantTitle: "Futura Wigs" }), "");
    assert.equal(variantLabel({ productTitle: "Futura Wigs", variantTitle: "Default" }), "");
    assert.equal(variantLabel({ title: "Futura Wigs", variantTitle: "" }), "");
    assert.equal(variantLabel({ productTitle: "Futura Body Wave", variantTitle: "18\" / 1B" }), "18\" / 1B");
  });
});

describe("upload time limit", () => {
  it("gives bigger photos more time on slow connections, within sensible bounds", async () => {
    const { uploadTimeoutMs } = await import("../src/components/admin/MediaPicker");
    assert.equal(uploadTimeoutMs(100_000), 60_000, "small photos: at least a minute");
    assert.ok(uploadTimeoutMs(1_500_000) > 140_000, "a 1.5 MB photo gets well over two minutes");
    assert.ok(uploadTimeoutMs(2_900_000) >= 240_000, "the largest allowed photo gets about four minutes");
    assert.equal(uploadTimeoutMs(50_000_000), 300_000, "never more than five minutes");
  });
});

describe("store menu and collection order", () => {
  const col = (handle: string, title: string, position = 0, productCount = 5) => ({ id: handle, handle, title, summary: "", description: "", image: null, banner: null, status: "published" as const, position, productCount, seo: {} });
  it("puts Futura Wigs first and builds the menu from collections", async () => {
    const { orderCollections, displayName } = await import("../src/lib/collections");
    const { storeNavigation } = await import("../src/lib/navigation");
    const ordered = orderCollections([col("wig-tools", "WIG TOOLS"), col("futura-wigs", "FUTURA WIGS"), { ...col("old", "Old"), status: "archived" as const }] as never);
    assert.deepEqual(ordered.map((c) => c.handle), ["futura-wigs", "wig-tools"]);
    assert.equal(displayName("WIG TOOLS"), "Wig Tools");
    assert.equal(displayName("Bone straight"), "Bone straight");
    const nav = storeNavigation({ main: [], footer: [] }, ordered);
    assert.deepEqual(nav.main.map((i) => i.label), ["Shop", "Futura Wigs", "Wig Tools", "New in", "Track order", "Contact"]);
    assert.ok(nav.main[0]!.children!.some((c) => c.href === "/collections/futura-wigs"));
    const custom = { main: [{ id: "x", label: "Custom", href: "/x" }], footer: [] };
    assert.deepEqual(storeNavigation(custom, ordered).main, custom.main, "a menu saved in admin always wins");
  });
});

describe("paging when the API returns everything at once", () => {
  const card = (i: number, price: number, createdAt: string) => ({ id: `p${i}`, handle: `p${i}`, title: `Product ${i}`, subtitle: "", image: null, hoverImage: null, priceRange: { min: price, max: price }, compareAtPriceRange: null, availability: "in_stock" as const, rating: { average: 0, count: 0 }, swatches: null, badges: [], createdAt });
  const all = { items: Array.from({ length: 40 }, (_, i) => card(i, (40 - i) * 100, `2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`)), page: 1, pageSize: 40, total: 40, totalPages: 1, facets: [], priceBounds: { min: 0, max: 0 } };
  it("pages 15 at a time, sorts, and leaves properly paged results alone", async () => {
    const { pageLocally } = await import("../src/lib/listing");
    const p3 = pageLocally(all, { page: 3, pageSize: 15 });
    assert.equal(p3.items.length, 10);
    assert.equal(p3.totalPages, 3);
    assert.equal(p3.total, 40);
    assert.equal(pageLocally(all, { page: 9, pageSize: 15 }).page, 3, "a page past the end shows the last page");
    const cheap = pageLocally(all, { page: 1, pageSize: 15, sort: "price_asc" });
    assert.equal(cheap.items[0]!.priceRange.min, 100);
    const newest = pageLocally(all, { page: 1, pageSize: 15, sort: "newest" });
    assert.ok(Date.parse(newest.items[0]!.createdAt!) >= Date.parse(newest.items[1]!.createdAt!));
    const paged = { ...all, items: all.items.slice(0, 15), total: 40, totalPages: 3 };
    assert.equal(pageLocally(paged, { page: 1, pageSize: 15 }), paged, "already paged by the API: untouched");
  });
});

describe("Shop by collection tiles", () => {
  const col = (handle: string, title: string, image = true) => ({ id: handle, handle, title, summary: "", description: "", image: image ? { id: "m", url: `/x/${handle}.jpg`, alt: "", width: 1, height: 1, mimeType: "image/jpeg", sizeBytes: 1, tags: [], createdAt: "" } : null, banner: null, status: "published" as const, position: 0, productCount: 3, seo: {} });
  it("shows real collections, then Braid extensions, Bone straight and Bouncy wig, and drops a style once it's a real collection", async () => {
    const { collectionTiles } = await import("../src/components/store/home/StaticHome");
    const two = collectionTiles([col("futura-wigs", "FUTURA WIGS"), col("wig-tools", "WIG TOOLS")] as never);
    assert.deepEqual(two.map((t) => t.label), ["Futura Wigs", "Braid extensions", "Bone straight", "Bouncy wig"], "Wig Tools stays out of the circles");
    const withBone = collectionTiles([col("futura-wigs", "FUTURA WIGS"), col("bone", "BONE STRAIGHT"), col("wig-tools", "WIG TOOLS")] as never);
    assert.deepEqual(withBone.map((t) => t.label), ["Futura Wigs", "Bone Straight", "Braid extensions", "Bouncy wig"]);
    assert.equal(withBone[1]!.href, "/collections/bone");
  });
  it("payment settings: partial server reply is filled in, save sends Paystack only", async () => {
    const { normalizePaymentSettings, paystackOnlySettings } = await import("../src/lib/paystack");
    const n = normalizePaymentSettings({ paystack: { enabled: true, mode: "test", publicKey: " pk_test_abc ", secretKey: "sk_test_x" } });
    assert.equal(n.flutterwave.enabled, false);
    assert.equal(n.payOnDelivery.states.length, 0);
    assert.ok(!("secretKey" in n.paystack));
    const body = paystackOnlySettings({ ...n, bankTransfer: { ...n.bankTransfer, enabled: true } });
    assert.equal(body.paystack.publicKey, "pk_test_abc");
    assert.equal(body.bankTransfer.enabled, false);
    assert.ok(!JSON.stringify(body).includes("sk_"));
    assert.equal(normalizePaymentSettings(null).paystack.mode, "test");
  });
  it("delivery quotes: live { rates } shape is unwrapped and the delivery time read", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const live = { rates: [{ id: "local", label: "Standard delivery", amount: 250000, currency: "NGN", estimatedDays: "3-7 business days" }] };
    const q = normalizeResponse("getShippingRates", live) as { id: string; etaDays: [number, number] | null; description: string; amount: number }[];
    assert.equal(validateResponse("getShippingRates", q), null);
    assert.deepEqual(q[0]!.etaDays, [3, 7]);
    assert.equal(q[0]!.amount, 250000);
    const odd = normalizeResponse("getShippingRates", { rates: [{ id: "x", label: "Pickup", amount: 0, estimatedDays: "Same day pickup" }] }) as { etaDays: unknown; description: string }[];
    assert.equal(odd[0]!.etaDays, null);
    assert.equal(odd[0]!.description, "Same day pickup");
    assert.notEqual(validateResponse("getShippingRates", { rates: "nope" }), null);
  });
  it("store order replies: live { order: { items } } shape becomes a full order", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const live = { order: { id: "o1", number: "QLH-ABC-123", accessToken: null, status: "pending", paymentStatus: "paid", fulfillmentStatus: "unfulfilled", paymentMethod: "paystack", email: "a@b.co", phone: "0803", shippingAddress: { firstName: "A", lastName: "B", line1: "1 Road", city: "Ikeja", state: "Lagos", phone: "0803", country: "NG" }, totals: { subtotal: 5500000, discountTotal: 0, shippingTotal: 0, total: 5500000, currency: "NGN" }, items: [{ productId: "p1", variantId: "v1", title: "Futura", quantity: 1, unitPrice: 5500000 }], itemCount: 1, createdAt: "2026-11-02T13:40:00Z" } };
    for (const name of ["getOrder", "verifyPayment", "trackOrder"] as const) {
      const o = normalizeResponse(name, live) as { lines: { lineTotal: number }[]; number: string; paymentStatus: string; timeline: unknown[] };
      assert.equal(validateResponse(name, o), null, name);
      assert.equal(o.number, "QLH-ABC-123");
      assert.equal(o.paymentStatus, "paid");
      assert.equal(o.lines[0]!.lineTotal, 5500000);
      assert.deepEqual(o.timeline, []);
    }
    assert.notEqual(validateResponse("verifyPayment", live), null);
  });
  it("customer account: live shapes for login, account, addresses and wishlist", async () => {
    const { normalizeResponse, normalizeRequest } = await import("../src/lib/api/normalize");
    const { validateResponse } = await import("../src/lib/api/validate");
    const login = normalizeResponse("customerLogin", { customer: { id: "c1", name: "Ada Grace Obi", email: "a@b.co" } }) as { customer: { firstName: string; lastName: string } };
    assert.equal(validateResponse("customerLogin", login), null);
    assert.equal(login.customer.firstName, "Ada");
    assert.equal(login.customer.lastName, "Grace Obi");
    const acct = normalizeResponse("getCustomerAccount", { customer: { id: "c1", firstName: "Ada", lastName: "Obi", email: "a@b.co", phone: null, createdAt: "x" } }) as { firstName: string };
    assert.equal(acct.firstName, "Ada");
    const row = { id: "a1", customer_id: "c1", label: "Home", recipient: "Ada Obi", line1: "1 Allen Ave", line2: "Flat 2 · Landmark: Opposite the bank", city: "Ikeja", state: "Lagos", postal_code: "", country: "NG", phone: "0803", is_default: true };
    const list = normalizeResponse("listAddresses", { items: [row] }) as { firstName: string; lastName: string; isDefault: boolean; line2: string; landmark: string }[];
    assert.equal(list[0]!.firstName, "Ada");
    assert.equal(list[0]!.isDefault, true);
    assert.equal(list[0]!.line2, "Flat 2");
    assert.equal(list[0]!.landmark, "Opposite the bank");
    // A save that answers only { address } is left alone (the page reloads the list).
    assert.ok(!Array.isArray(normalizeResponse("saveAddress", { address: row })));
    const body = normalizeRequest("saveAddress", { label: "Home", firstName: "Ada", lastName: "Obi", phone: "0803", line1: "1 Allen Ave", line2: "Flat 2", landmark: "Opposite the bank", city: "Ikeja", state: "Lagos", country: "NG", isDefault: true }, true) as Record<string, unknown>;
    assert.equal(body.recipient, "Ada Obi");
    assert.equal(body.line2, "Flat 2 · Landmark: Opposite the bank");
    assert.ok(!("firstName" in body) && !("id" in body));
    const back = normalizeResponse("listAddresses", { items: [{ ...row, line2: body.line2 }] }) as { line2: string; landmark: string }[];
    assert.equal(back[0]!.landmark, "Opposite the bank");
    assert.deepEqual(normalizeRequest("saveAddress", { firstName: "A" }, false), { firstName: "A" });
    assert.deepEqual(normalizeResponse("getWishlist", { items: [{ id: "p1", title: "x" }] }), { productIds: ["p1"] });
    assert.deepEqual(normalizeResponse("replaceWishlist", { items: ["p1", "p2"] }), { productIds: ["p1", "p2"] });
    assert.deepEqual(normalizeResponse("getWishlist", { productIds: ["p9"] }), { productIds: ["p9"] });
  });
  it("pageLocally sorts a single page too (search results ignore sort on the live API)", async () => {
    const { pageLocally } = await import("../src/lib/listing");
    const card = (id: string, price: number) => ({ id, title: id, subtitle: "", priceRange: { min: price, max: price }, rating: { average: 0, count: 0 }, availability: "in_stock" }) as never;
    const listing = { items: [card("a", 300), card("b", 100), card("c", 200)], page: 1, pageSize: 15, total: 3, totalPages: 1 } as never;
    assert.deepEqual(pageLocally(listing, { sort: "price_asc", pageSize: 15 }).items.map((p: { id: string }) => p.id), ["b", "c", "a"]);
    assert.deepEqual(pageLocally(listing, { sort: "price_desc", pageSize: 15 }).items.map((p: { id: string }) => p.id), ["a", "c", "b"]);
    assert.equal(pageLocally(listing, { pageSize: 15 }), listing);
  });
  it("staff invite: live { staff, invitation } reply keeps the one-time token", async () => {
    const { normalizeResponse } = await import("../src/lib/api/normalize");
    const r = normalizeResponse("adminInviteStaff", { staff: { id: "s2", name: "Client", email: "c@x.co", role: "owner", status: "invited" }, invitation: { token: "t".repeat(40), expiresAt: "2026-11-12T00:00:00Z" } }) as { roleId: string; invitation?: { token: string } };
    assert.equal(r.roleId, "owner");
    assert.equal(r.invitation?.token.length, 40);
  });
  describe("rate limiting (429)", () => {
    const limited = (retryAfter?: string) => new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Slow down" } }), { status: 429, headers: { "Content-Type": "application/json", ...(retryAfter !== undefined ? { "Retry-After": retryAfter } : {}) } });

    it("retries a GET once after a 429 and succeeds", async () => {
      stub(limited("0"), json(200, goodCart));
      const cart = await createApiClient("https://x.test").call("getCart", { params: { cartId: "c1" } });
      assert.equal(cart.id, "c1");
      assert.equal(calls.length, 2);
    });

    it("gives up after one retry and surfaces 429 rate_limited", async () => {
      stub(limited("0"), limited("0"), json(200, goodCart));
      await assert.rejects(createApiClient("https://x.test").call("getCart", { params: { cartId: "c1" } }), (e: unknown) => e instanceof ApiError && e.status === 429 && e.code === "rate_limited");
      assert.equal(calls.length, 2);
    });

    it("never retries writes on 429", async () => {
      stub(limited("0"), json(200, goodCart));
      await assert.rejects(createApiClient("https://x.test").call("createCart", { body: { lines: [] } }), (e: unknown) => e instanceof ApiError && e.status === 429);
      assert.equal(calls.length, 1);
    });

    it("reads Retry-After and caps the wait; bad or missing values use a short default", async () => {
      const { parseRetryAfter, rateLimitWait, MAX_RATE_LIMIT_WAIT_MS, DEFAULT_RATE_LIMIT_WAIT_MS } = await import("../src/lib/api/client");
      assert.equal(parseRetryAfter("1"), 1000);
      assert.equal(parseRetryAfter("0.5"), 500);
      assert.equal(parseRetryAfter("soon"), undefined);
      assert.equal(parseRetryAfter(null), undefined);
      const now = Date.parse("2026-11-06T00:00:00Z");
      assert.equal(parseRetryAfter("Fri, 06 Nov 2026 00:00:03 GMT", now), 3000);
      assert.equal(parseRetryAfter("Thu, 05 Nov 2026 23:59:00 GMT", now), 0);
      assert.equal(rateLimitWait(120_000), MAX_RATE_LIMIT_WAIT_MS);
      assert.equal(rateLimitWait(undefined), DEFAULT_RATE_LIMIT_WAIT_MS);
      assert.equal(rateLimitWait(800), 800);
    });

    it("an invalid Retry-After still retries once (after the short default wait)", async () => {
      stub(limited("not-a-number"), json(200, goodCart));
      const t0 = Date.now();
      const cart = await createApiClient("https://x.test").call("getCart", { params: { cartId: "c1" } });
      assert.equal(cart.id, "c1");
      assert.ok(Date.now() - t0 < 1500);
    });
  });
  it("admin session keeps the account-owner flag from the live API", async () => {
    const { normalizeAdminSession } = await import("../src/lib/api/normalize");
    const s = normalizeAdminSession({ staff: { id: "s1", name: "Builder", email: "foluceen@gmail.com", role: "owner", status: "active", isAccountOwner: true }, permissions: ["*"] }) as { staff: { isAccountOwner?: boolean } };
    assert.equal(s.staff.isAccountOwner, true);
    const t = normalizeAdminSession({ staff: { id: "s2", name: "Client", email: "c@x.co", role: "owner", status: "active", isAccountOwner: false }, permissions: ["*"] }) as { staff: { isAccountOwner?: boolean } };
    assert.equal(t.staff.isAccountOwner, false);
  });
  it("store distance: Osogbo to the shop is about 28 km, under an hour by car", async () => {
    const { haversineKm, roughDriveMinutes, formatDuration } = await import("../src/lib/distance");
    const km = haversineKm({ lat: 7.7827, lng: 4.5418 }, { lat: 7.631163418406907, lng: 4.74636153085107 });
    assert.ok(km > 27 && km < 29, String(km));
    assert.ok(roughDriveMinutes(km) < 60);
    assert.equal(roughDriveMinutes(0.2), 3);
    assert.equal(formatDuration(45), "45 min");
    assert.equal(formatDuration(130), "2 h 10 min");
  });
});

describe("store closed mode", () => {
  const load = () => import("../src/lib/store-closed");

  it("reads the setting safely, defaulting to open", async () => {
    const { normalizeStoreClosed } = await load();
    assert.equal(normalizeStoreClosed(undefined).enabled, false);
    assert.equal(normalizeStoreClosed({ enabled: "yes" }).enabled, false, "only a real true closes the store");
    const s = normalizeStoreClosed({ enabled: true, title: "  ", message: "Back soon" });
    assert.equal(s.enabled, true);
    assert.equal(s.title, "We'll be back soon");
    assert.equal(s.message, "Back soon");
  });

  it("keeps order, tracking and policy pages open while closed", async () => {
    const { openWhileClosed } = await load();
    const slugs = ["terms", "privacy", "refund-policy"];
    for (const p of ["/order/QLH-1001", "/track", "/track/", "/terms", "/privacy/"]) assert.equal(openWhileClosed(p, slugs), true, p);
    for (const p of ["/", "/products/futura-wig", "/collections", "/cart", "/checkout", "/contact", "/terms/x", "/orders"]) assert.equal(openWhileClosed(p, slugs), false, p);
  });
});

describe("storefront refresh route auth", () => {
  it("accepts only the exact backend secret", async () => {
    const { revalidateAuthorized } = await import("../src/lib/revalidate-auth");
    const secret = "s3cret-value-that-is-long-enough-123";
    assert.equal(revalidateAuthorized(`Bearer ${secret}`, secret), true);
    assert.equal(revalidateAuthorized(`Bearer ${secret}x`, secret), false);
    assert.equal(revalidateAuthorized(secret, secret), false, "needs the Bearer prefix");
    assert.equal(revalidateAuthorized(null, secret), false);
    assert.equal(revalidateAuthorized("Bearer short", "short"), false, "a weak secret disables the route");
    assert.equal(revalidateAuthorized("Bearer anything", undefined), false, "no secret, no refresh");
  });

  it("refuses unsigned, badly signed, malformed and stale signature requests", async () => {
    const { signatureAuthorized } = await import("../src/lib/revalidate-auth");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const now = Date.now();
    const ts = String(now);
    const other = generateKeyPairSync("ed25519").privateKey;
    const forged = sign(null, Buffer.from(`revalidate:${ts}`), other).toString("base64");
    assert.equal(signatureAuthorized(ts, forged, now), false, "a different key is refused");
    assert.equal(signatureAuthorized(null, forged, now), false);
    assert.equal(signatureAuthorized(ts, null, now), false);
    assert.equal(signatureAuthorized("12345", forged, now), false, "timestamp must be ms");
    assert.equal(signatureAuthorized(String(now - 10 * 60 * 1000), forged, now), false, "stale");
    assert.equal(signatureAuthorized(ts, "not base64 !!", now), false);
  });
});

describe("VPS image loader", () => {
  it("builds same-domain imgproxy URLs for local and remote images", async () => {
    const { default: loader } = await import("../src/lib/image-loader");
    assert.equal(loader({ src: "/media/hero/a.webp", width: 640, quality: 75 }), `/img/insecure/rs:fit:640:0:0/q:75/plain/${encodeURIComponent("https://www.queenluxuryhair.store/media/hero/a.webp")}@webp`);
    const remote = loader({ src: "https://api.queenluxuryhair.store/media/p.jpg?v=2", width: 1024 });
    assert.ok(remote.startsWith("/img/insecure/rs:fit:1024:0:0/q:75/plain/"));
    assert.ok(remote.includes(encodeURIComponent("?v=2")), "query string is escaped, not passed to imgproxy");
  });
});
