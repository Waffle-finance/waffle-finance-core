import { describe, it, expect, vi, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import { exportRoutes } from "../src/server/routes/export.js";
import type { OrderExportService } from "../src/services/order-export.js";

const originalKeys = process.env.COORDINATOR_OPERATOR_KEYS;
afterEach(() => {
  if (originalKeys === undefined) delete process.env.COORDINATOR_OPERATOR_KEYS;
  else process.env.COORDINATOR_OPERATOR_KEYS = originalKeys;
});

function makeApp() {
  process.env.COORDINATOR_OPERATOR_KEYS = "schema-test-key";
  const exportOrders = vi.fn().mockResolvedValue({ orders: [], totalCount: 0, metadata: {} });
  const app = express();
  app.use(express.json());
  app.use("/api", exportRoutes({ exportOrders } as unknown as OrderExportService));
  return { app, exportOrders };
}

describe("POST /api/export/orders schema validation", () => {
  it.each([{ orderIds: [""] }, { orderIds: ["   "] }, { orderIds: ["valid-id", ""] }, { orderIds: [] }])("rejects invalid order IDs $orderIds before service access", async ({ orderIds }) => {
    const { app, exportOrders } = makeApp();
    const response = await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ orderIds }).expect(400);
    expect(response.body.error).toBe("validation_error");
    expect(exportOrders).not.toHaveBeenCalled();
  });

  it("accepts valid IDs and passes them to the export service", async () => {
    const { app, exportOrders } = makeApp();
    await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ orderIds: ["first", "second"] }).expect(200);
    expect(exportOrders).toHaveBeenCalledTimes(1);
    expect(exportOrders).toHaveBeenCalledWith({ orderIds: ["first", "second"] });
  });

  it("allows omitted IDs for a filtered bulk export", async () => {
    const { app, exportOrders } = makeApp();
    await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ status: "completed" }).expect(200);
    expect(exportOrders).toHaveBeenCalledWith({ status: "completed" });
  });

  it.each([1, 1000])("accepts boundary limit=%s on POST /api/export/orders", async (limit) => {
    const { app, exportOrders } = makeApp();
    await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ status: "completed", limit }).expect(200);
    expect(exportOrders).toHaveBeenCalledWith({ status: "completed", limit });
  });

  it.each([0, -5, 1001, 1.5, "abc", true, [10]])("rejects invalid limit=%j on POST /api/export/orders before service access", async (limit) => {
    const { app, exportOrders } = makeApp();
    const response = await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ status: "completed", limit }).expect(400);
    expect(response.body.error).toBe("validation_error");
    expect(exportOrders).not.toHaveBeenCalled();
  });

  it("rejects orderIds exceeding 1000 entries on POST /api/export/orders", async () => {
    const { app, exportOrders } = makeApp();
    const orderIds = Array.from({ length: 1001 }, (_, i) => `order-${i}`);
    const response = await request(app).post("/api/export/orders")
      .set("Authorization", "Bearer schema-test-key").send({ orderIds }).expect(400);
    expect(response.body.error).toBe("validation_error");
    expect(exportOrders).not.toHaveBeenCalled();
  });
});

describe("GET /api/orders/export limit validation", () => {
  it("uses default limit 100 when omitted and accepts boundaries 1 and 1000", async () => {
    const { app, exportOrders } = makeApp();
    await request(app).get("/api/orders/export")
      .set("Authorization", "Bearer schema-test-key").expect(200);
    await request(app).get("/api/orders/export")
      .set("Authorization", "Bearer schema-test-key").query({ limit: "1" }).expect(200);
    await request(app).get("/api/orders/export")
      .set("Authorization", "Bearer schema-test-key").query({ limit: "1000" }).expect(200);
    expect(exportOrders).toHaveBeenNthCalledWith(1, expect.objectContaining({ limit: 100 }));
    expect(exportOrders).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1 }));
    expect(exportOrders).toHaveBeenNthCalledWith(3, expect.objectContaining({ limit: 1000 }));
  });

  it.each(["0", "-1", "1001", "2.5", "notanumber", ""])("rejects invalid limit=%j on GET /api/orders/export before service access", async (limit) => {
    const { app, exportOrders } = makeApp();
    const response = await request(app).get("/api/orders/export")
      .set("Authorization", "Bearer schema-test-key").query({ limit }).expect(400);
    expect(response.body.error).toBe("validation_error");
    expect(exportOrders).not.toHaveBeenCalled();
  });
});

