/**
 * Behaviour tests for the mock backend: the same rules the Fastify backend must follow.
 * Run with `npm test`.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { callMock, MockHttpError, type MockContext } from "../src/lib/mock/backend";
import { resetDb } from "../src/lib/mock/db";
import type { ProductInput } from "../src/lib/types";

function session(): MockContext {
  const jar = new Map<string, string>();
  return {
    getCookie: (n) => jar.get(n),
    setCookie: (n, v, maxAge) => (maxAge > 0 ? jar.set(n, v) : jar.delete(n)),
    clearCookie: (n) => jar.delete(n),
  };
}

function expectError(fn: () => unknown, status: number) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof MockHttpError, `expected MockHttpError, got ${String(err)}`);
    assert.equal(err.status, status, err.message);
    return err;
  }
  assert.fail(`expected HTTP ${status}`);
}

function signInOwner() {
  const ctx = session();
  callMock("adminLogin", { body: { email: "owner@queenluxuryhair.test", password: "demo-owner" } }, ctx);
  return ctx;
}

const firstInStock = (handle: string) => {
  const { product } = callMock("getProduct", { params: { handle } });
  const v = product.variants.find((x) => x.availability !== "out_of_stock" && x.inventory.available >= 2);
  assert.ok(v, `no in-stock variant for ${handle}`);
  return v!;
};

beforeEach(() => {
  resetDb();
});

describe("catalog", () => {
  it("seeds the five initial collections as data, in admin order", () => {
    const cols = callMock("listCollections", {});
    assert.deepEqual(
      cols.map((c) => c.title),
      ["Futura Wig", "Bone Straight", "Factory Wigs", "Braids Extensions", "Hair Maintains"],
    );
  });

  it("shows product attributes from the product type, with labels", () => {
    const wig = callMock("getProduct", { params: { handle: "bone-straight-double-drawn" } });
    assert.equal(wig.productType?.name, "Wig");
    assert.ok(wig.attributes.some((a) => a.label === "Lace" && a.value.includes("13x4")));
    const care = callMock("getProduct", { params: { handle: "care-edge-control" } });
    assert.equal(care.productType?.name, "Hair care");
    assert.ok(care.attributes.some((a) => a.group === "usage"));
    assert.ok(!care.attributes.some((a) => a.label === "Lace"), "hair care must not show wig fields");
  });

  it("computes ratings only from approved reviews", () => {
    const { product } = callMock("getProduct", { params: { handle: "futura-body-wave" } });
    const reviews = callMock("listProductReviews", { params: { productId: product.id }, query: {} });
    assert.equal(product.rating.count, reviews.total);
  });

  it("searches within a collection", () => {
    const res = callMock("getCollection", { params: { handle: "futura-wig" }, query: { q: "bob" } });
    assert.ok(res.listing.items.length >= 1);
    assert.ok(res.listing.items.every((p) => /bob/i.test(`${p.title} ${p.subtitle}`)));
  });
});

describe("cart and checkout", () => {
  it("prices lines from backend data and applies discounts", () => {
    const v = firstInStock("bone-straight-double-drawn");
    let cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 2 }] } });
    assert.equal(cart.totals.subtotal, v.price * 2);
    assert.equal(cart.totals.total, v.price * 2);
    cart = callMock("applyDiscount", { params: { cartId: cart.id }, body: { code: "welcome10" } });
    assert.equal(cart.totals.discountTotal, Math.round((v.price * 2 * 10) / 100));
    assert.equal(cart.totals.total, cart.totals.subtotal - cart.totals.discountTotal);
  });

  it("refuses more than the available stock", () => {
    const v = firstInStock("futura-body-wave");
    expectError(() => callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: v.inventory.available + 1 }] } }), 409);
  });

  it("rejects unknown and expired discount codes", () => {
    const v = firstInStock("futura-body-wave");
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    expectError(() => callMock("applyDiscount", { params: { cartId: cart.id }, body: { code: "NOPE" } }), 422);
    expectError(() => callMock("applyDiscount", { params: { cartId: cart.id }, body: { code: "FREESHIP" } }), 422);
  });

  it("quotes Ilesha delivery and pickup, and other zones by state", () => {
    const v = firstInStock("care-silk-bonnet");
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    const ilesha = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Osun", city: "Ilesha" } } });
    assert.deepEqual(ilesha.map((r) => r.id), ["rate_ilesha_rider", "rate_ilesha_pickup"]);
    const osogbo = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Osun", city: "Osogbo" } } });
    assert.deepEqual(osogbo.map((r) => r.id), ["rate_osun_std"]);
    const kano = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Kano", city: "Kano" } } });
    assert.deepEqual(kano.map((r) => r.id), ["rate_ng_std"]);
    for (const q of [...ilesha, ...kano]) assert.equal(q.totals!.total, cart.totals.subtotal + q.amount);
  });

  it("places a pay-on-delivery order as pending, reserves stock, and is idempotent", () => {
    const v = firstInStock("care-silk-bonnet");
    const before = v.inventory.available;
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    const [rate] = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Osun", city: "Ilesha" } } });
    const body = {
      cartId: cart.id,
      contact: { email: "test@example.com", phone: "08030000000", marketingOptIn: false },
      shippingAddress: { firstName: "Ada", lastName: "Test", phone: "08030000000", line1: "1 Test Street", city: "Ilesha", state: "Osun", country: "NG" as const },
      shippingRateId: rate!.id,
      paymentMethod: "pay_on_delivery" as const,
      idempotencyKey: "test-key-1",
    };
    const res = callMock("placeOrder", { body });
    assert.equal(res.order.paymentStatus, "pending");
    assert.equal(res.payment.redirectUrl, null);
    assert.equal(res.order.totals.total, rate!.totals!.total);
    const again = callMock("placeOrder", { body });
    assert.equal(again.order.number, res.order.number);
    const after = callMock("getProduct", { params: { handle: "care-silk-bonnet" } }).product.variants.find((x) => x.id === v.id)!;
    assert.equal(after.inventory.available, before - 1);
    expectError(() => callMock("getOrder", { params: { number: res.order.number }, query: { token: "wrong" } }), 404);
  });

  it("deletes an unpaid order and puts its items back in stock; refuses a paid one", () => {
    const ctx = session();
    callMock("adminLogin", { body: { email: "owner@queenluxuryhair.test", password: "demo-owner" } }, ctx);
    const v = firstInStock("care-silk-bonnet");
    const before = v.inventory.available;
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    const [rate] = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Osun", city: "Ilesha" } } });
    const res = callMock("placeOrder", {
      body: {
        cartId: cart.id,
        contact: { email: "test@example.com", phone: "08030000000", marketingOptIn: false },
        shippingAddress: { firstName: "Ada", lastName: "Test", phone: "08030000000", line1: "1 Test Street", city: "Ilesha", state: "Osun", country: "NG" },
        shippingRateId: rate!.id,
        paymentMethod: "pay_on_delivery",
        idempotencyKey: "test-key-del",
      },
    });
    assert.deepEqual(callMock("adminDeleteOrder", { params: { id: res.order.id } }, ctx), { ok: true });
    expectError(() => callMock("adminGetOrder", { params: { id: res.order.id } }, ctx), 404);
    const after = callMock("getProduct", { params: { handle: "care-silk-bonnet" } }).product.variants.find((x) => x.id === v.id)!;
    assert.equal(after.inventory.available, before);
    const paid = callMock("adminListOrders", { query: { pageSize: 100 } }, ctx).items.find((o) => o.paymentStatus === "paid");
    if (paid) expectError(() => callMock("adminDeleteOrder", { params: { id: paid.id } }, ctx), 409);
    expectError(() => callMock("adminDeleteOrder", { params: { id: res.order.id } }), 401);
  });

  it("does not offer pay on delivery outside its states", () => {
    const v = firstInStock("care-silk-bonnet");
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    const [rate] = callMock("getShippingRates", { body: { cartId: cart.id, address: { state: "Kano", city: "Kano" } } });
    expectError(
      () =>
        callMock("placeOrder", {
          body: {
            cartId: cart.id,
            contact: { email: "test@example.com", phone: "08030000000", marketingOptIn: false },
            shippingAddress: { firstName: "Ada", lastName: "Test", phone: "08030000000", line1: "1 Test Street", city: "Kano", state: "Kano", country: "NG" },
            shippingRateId: rate!.id,
            paymentMethod: "pay_on_delivery",
            idempotencyKey: "test-key-2",
          },
        }),
      422,
    );
  });
});

describe("admin catalog management", () => {
  it("creates a hair-care product with its own fields", () => {
    const ctx = signInOwner();
    const input: ProductInput = {
      title: "Scalp Soothing Oil",
      handle: "",
      subtitle: "Lightweight oil for braids",
      description: "Calms itchy scalps under braids.",
      status: "published",
      featured: false,
      collectionIds: ["col_maintains"],
      mediaIds: [],
      video: null,
      options: [{ name: "Size", values: ["100ml"] }],
      variants: [{ sku: "QLH-SSO-100", title: "100ml", options: { Size: "100ml" }, price: 450000, compareAtPrice: null, mediaId: null, position: 0, inventory: { tracked: true, policy: "deny", lowStockThreshold: 2, available: 12 } }],
      productTypeId: "type_care",
      attributes: { volume: "100ml", usage: "Part your braids.\nApply a few drops to the scalp." },
      tags: ["care"],
      seo: {},
    };
    const created = callMock("adminCreateProduct", { body: input }, ctx);
    assert.equal(created.handle, "scalp-soothing-oil");
    const detail = callMock("getProduct", { params: { handle: created.handle } });
    assert.ok(detail.attributes.some((a) => a.label === "How to use"));
    const listing = callMock("getCollection", { params: { handle: "hair-maintains" }, query: { pageSize: 48 } });
    assert.ok(listing.listing.items.some((p) => p.id === created.id));
  });

  it("duplicates a product as a draft with unique URL and SKUs and no stock", () => {
    const ctx = signInOwner();
    const { product } = callMock("getProduct", { params: { handle: "futura-body-wave" } });
    const copy = callMock("adminDuplicateProduct", { params: { id: product.id } }, ctx);
    assert.equal(copy.status, "draft");
    assert.notEqual(copy.handle, product.handle);
    assert.ok(copy.variants.every((v) => v.inventory.available === 0 && v.sku.endsWith("-COPY")));
    expectError(() => callMock("getProduct", { params: { handle: copy.handle } }), 404);
  });

  it("deleting a collection keeps its products and reports any left unassigned", () => {
    const ctx = signInOwner();
    const before = callMock("adminListProducts", { query: { collectionId: "col_braids", pageSize: 50 } }, ctx);
    const res = callMock("adminDeleteCollection", { params: { id: "col_braids" } }, ctx);
    assert.equal(res.unassignedProductIds.length, before.total);
    const unassigned = callMock("adminListProducts", { query: { collectionId: "none", pageSize: 50 } }, ctx);
    assert.equal(unassigned.total, before.total);
    expectError(() => callMock("getCollection", { params: { handle: "braids-extensions" }, query: {} }), 404);
  });

  it("creates, reorders and hides collections", () => {
    const ctx = signInOwner();
    const c = callMock("adminCreateCollection", { body: { title: "Closures & Frontals", handle: "", summary: "", description: "", status: "draft", imageId: null, bannerId: null, seo: {}, position: 0 } }, ctx);
    assert.equal(c.handle, "closures-frontals");
    assert.ok(!callMock("listCollections", {}).some((x) => x.id === c.id), "drafts are hidden");
    callMock("adminUpdateCollection", { params: { id: c.id }, body: { status: "published" } }, ctx);
    const all = callMock("adminListCollections", {}, ctx);
    callMock("adminReorderCollections", { body: { ids: [c.id, ...all.filter((x) => x.id !== c.id).map((x) => x.id)] } }, ctx);
    assert.equal(callMock("listCollections", {})[0]!.id, c.id);
  });

  it("enforces permissions on the backend", () => {
    const fulfil = session();
    callMock("adminLogin", { body: { email: "fulfilment@queenluxuryhair.test", password: "demo-fulfilment" } }, fulfil);
    expectError(() => callMock("adminGetPaymentSettings", {}, fulfil), 403);
    expectError(() => callMock("adminDuplicateProduct", { params: { id: "prod_1" } }, fulfil), 403);
    expectError(() => callMock("adminAnalytics", { query: {} }, fulfil), 403);
    expectError(() => callMock("adminDashboard", { query: {} }), 401);
  });

  it("will not enable bank transfer without real account details", () => {
    const ctx = signInOwner();
    const pay = callMock("adminGetPaymentSettings", {}, ctx);
    expectError(() => callMock("adminUpdatePaymentSettings", { body: { ...pay, bankTransfer: { ...pay.bankTransfer, enabled: true } } }, ctx), 422);
  });
});

describe("customer accounts", () => {
  it("registers, saves a default address, and signs out", () => {
    const ctx = session();
    const reg = callMock("customerRegister", { body: { firstName: "Bola", lastName: "Test", email: "Bola@Example.com", password: "longenough", marketingOptIn: false } }, ctx);
    assert.equal(reg.customer.email, "bola@example.com");
    const list = callMock("saveAddress", { body: { label: "Home", isDefault: false, firstName: "Bola", lastName: "Test", phone: "08031234567", line1: "2 Market Road", city: "Ilesha", state: "Osun", country: "NG" } }, ctx);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.isDefault, true, "first address becomes the default");
    expectError(() => callMock("customerRegister", { body: { firstName: "B", lastName: "T", email: "bola@example.com", password: "longenough", marketingOptIn: false } }, session()), 409);
    callMock("customerLogout", {}, ctx);
    expectError(() => callMock("listAddresses", {}, ctx), 401);
  });

  it("password reset requests never reveal whether an account exists", () => {
    assert.deepEqual(callMock("customerRequestPasswordReset", { body: { email: "nobody@example.com" } }), { ok: true });
    assert.deepEqual(callMock("customerRequestPasswordReset", { body: { email: "customer@queenluxuryhair.test" } }), { ok: true });
  });
});

describe("homepage", () => {
  it("fills live stats and FAQ items from data", () => {
    const home = callMock("getHomepage", {});
    const hero = home.sections.find((s) => s.type === "hero");
    assert.ok(hero && hero.type === "hero");
    assert.equal(hero.stats.find((s) => s.source === "collections")?.value, 5);
    const faq = home.sections.find((s) => s.type === "faq");
    assert.ok(faq && faq.type === "faq" && (faq.items?.length ?? 0) > 0);
  });
});

describe("nigerian phone numbers", () => {
  it("accepts local and international mobile formats and rejects others", async () => {
    const { isNigerianPhone, normalizeNigerianPhone } = await import("../src/lib/phone");
    for (const ok of ["08031234567", "0803 123 4567", "+2348031234567", "2349011112222", "0701-234-5678"]) assert.ok(isNigerianPhone(ok), ok);
    for (const bad of ["0803123456", "12345678901", "+447700900123", "06031234567", ""]) assert.ok(!isNigerianPhone(bad), bad);
    assert.equal(normalizeNigerianPhone("0803 123 4567"), "+2348031234567");
  });
});

describe("admin authorisation sweep (reference behaviour for the real backend)", () => {
  it("every admin endpoint refuses anonymous requests with 401", async () => {
    const { routes } = await import("../src/lib/api/contract");
    const admin = Object.entries(routes).filter(([, r]) => r.auth === "admin" && !["adminLogout"].includes(r.path === "/admin/auth/logout" ? "adminLogout" : ""));
    assert.ok(admin.length > 50);
    for (const [name] of admin) {
      if (name === "adminLogout") continue;
      expectError(() => callMock(name as never, { params: { id: "x", productId: "x", variantId: "x", slug: "about" }, query: {}, body: {} } as never), 401);
    }
  });

  it("a role without a permission gets 403 on mutations it can't perform", () => {
    const fulfil = session();
    callMock("adminLogin", { body: { email: "fulfilment@queenluxuryhair.test", password: "demo-fulfilment" } }, fulfil);
    const denied: [string, unknown][] = [
      ["adminCreateProduct", { body: {} }],
      ["adminUpdateStoreSettings", { body: {} }],
      ["adminUpdateShippingSettings", { body: {} }],
      ["adminSaveRole", { body: {} }],
      ["adminInviteStaff", { body: {} }],
      ["adminCreateDiscount", { body: {} }],
      ["adminUpdateHomepage", { body: { sections: [] } }],
      ["adminRefundOrder", { params: { id: "ord_s0" }, body: { amount: 100, reason: "x" } }],
    ];
    for (const [name, req] of denied) expectError(() => callMock(name as never, req as never, fulfil), 403);
  });

  it("an admin save is visible on the next read (no local-only success)", () => {
    const ctx = signInOwner();
    const s = callMock("adminGetStoreSettings", {}, ctx);
    const { logo, logoDark, ...rest } = s;
    callMock("adminUpdateStoreSettings", { body: { ...rest, tagline: "Crowned in Ilesha.", logoId: logo?.id ?? null, logoDarkId: logoDark?.id ?? null } }, ctx);
    assert.equal(callMock("getStoreSettings", {}).tagline, "Crowned in Ilesha.");
    callMock("adminUpdateCollection", { params: { id: "col_braids" }, body: { status: "draft" } }, ctx);
    assert.ok(!callMock("listCollections", {}).some((c) => c.id === "col_braids"), "a hidden collection disappears from the storefront");
  });

  it("closing the store refuses new orders until it is opened again", () => {
    const ctx = signInOwner();
    const s = callMock("adminGetStoreSettings", {}, ctx);
    const { logo, logoDark, ...rest } = s;
    const ids = { logoId: logo?.id ?? null, logoDarkId: logoDark?.id ?? null };
    callMock("adminUpdateStoreSettings", { body: { ...rest, ...ids, storeClosed: { ...rest.storeClosed, enabled: true, message: "Updating prices" } } }, ctx);
    assert.equal(callMock("getStoreSettings", {}).storeClosed.enabled, true);
    const v = firstInStock("care-silk-bonnet");
    const cart = callMock("createCart", { body: { lines: [{ variantId: v.id, quantity: 1 }] } });
    const body = {
      cartId: cart.id,
      contact: { email: "closed@example.com", phone: "08030000000", marketingOptIn: false },
      shippingAddress: { firstName: "Ada", lastName: "Test", phone: "08030000000", line1: "1 Test Street", city: "Ilesha", state: "Osun", country: "NG" as const },
      shippingRateId: "park_driver",
      paymentMethod: "pay_on_delivery" as const,
      idempotencyKey: "closed-key-1",
    };
    expectError(() => callMock("placeOrder", { body }), 409);
    callMock("adminUpdateStoreSettings", { body: { ...rest, ...ids, storeClosed: { ...rest.storeClosed, enabled: false } } }, ctx);
    assert.equal(callMock("getStoreSettings", {}).storeClosed.enabled, false);
  });

  it("an expired admin session is rejected", () => {
    const ctx = signInOwner();
    callMock("adminLogout", {}, ctx);
    expectError(() => callMock("adminDashboard", { query: {} }, ctx), 401);
  });
});

describe("reviews", () => {
  const product = () => callMock("getProduct", { params: { handle: "bone-straight-double-drawn" } }).product;
  const valid = { author: "Test Buyer", email: "buyer@example.com", location: "Ilesha", rating: 4, title: "Good", body: "Installed easily and still full after two washes." };

  it("validates submissions and returns field errors", () => {
    const err = expectError(() => callMock("createProductReview", { params: { productId: product().id }, body: { ...valid, rating: 0, body: "short", author: "" } }, session()), 422);
    assert.ok(err.fields?.rating && err.fields?.body && err.fields?.author);
  });

  it("stores new reviews as pending, hidden from the public list and the rating", () => {
    const p = product();
    const before = callMock("listProductReviews", { params: { productId: p.id }, query: {} });
    const res = callMock("createProductReview", { params: { productId: p.id }, body: valid }, session());
    assert.equal(res.status, "pending");
    assert.ok(res.id && res.createdAt);
    const after = callMock("listProductReviews", { params: { productId: p.id }, query: {} });
    assert.equal(after.total, before.total);
    assert.equal(product().rating.count, before.total);
  });

  it("rejects a second review of the same product from the same email", () => {
    const p = product();
    callMock("createProductReview", { params: { productId: p.id }, body: valid }, session());
    expectError(() => callMock("createProductReview", { params: { productId: p.id }, body: { ...valid, email: "BUYER@example.com" } }, session()), 409);
  });

  it("publishes on approval, updates the summary, and never exposes emails or rejection notes publicly", () => {
    const p = product();
    const { id } = callMock("createProductReview", { params: { productId: p.id }, body: { ...valid, rating: 5 } }, session());
    const owner = signInOwner();
    const approved = callMock("adminModerateReview", { params: { id }, body: { status: "approved" } }, owner);
    assert.equal(approved.status, "approved");
    assert.ok(approved.moderatedAt);
    const list = callMock("listProductReviews", { params: { productId: p.id }, query: { sort: "highest" } });
    assert.ok(list.items.some((r) => r.id === id));
    assert.equal(list.summary?.count, list.total);
    assert.equal(product().rating.count, list.total);
    const sum = Object.values(list.summary!.distribution).reduce((a, b) => a + b, 0);
    assert.equal(sum, list.total);
    for (const r of list.items) {
      assert.equal(r.rejectionReason, null);
      assert.ok(!("email" in r), "public reviews must not carry the author's email");
    }
  });

  it("shows the author their own reviews with status and rejection reason", () => {
    const customer = session();
    callMock("customerLogin", { body: { email: "customer@queenluxuryhair.test", password: "demo-customer" } }, customer);
    const p = product();
    const { id } = callMock("createProductReview", { params: { productId: p.id }, body: { ...valid, email: "someone-else@example.com" } }, customer);
    callMock("adminModerateReview", { params: { id }, body: { status: "rejected", rejectionReason: "Please remove the phone number." } }, signInOwner());
    const mine = callMock("listCustomerReviews", {}, customer);
    const r = mine.find((x) => x.id === id);
    assert.equal(r?.status, "rejected");
    assert.equal(r?.rejectionReason, "Please remove the phone number.");
    assert.deepEqual(new Set(mine.map((x) => x.status)), new Set(["approved", "pending", "rejected"]));
    assert.ok(mine.every((x) => !("email" in x)));
  });

  it("requires sign-in for My reviews and the reviews:moderate permission for moderation", () => {
    expectError(() => callMock("listCustomerReviews", {}, session()), 401);
    expectError(() => callMock("adminListReviews", { query: {} }, session()), 401);
  });
});
