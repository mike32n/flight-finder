process.env.DB_PATH = ":memory:";

const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { getDb, initDb, closeDb } = require("../../db");
const { createUser, grantAdminByEmail } = require("../../models/userModel");
const adminRoutes = require("../../routes/adminRoutes");
const planDefaults = require("../../config/planDefaults");

const app = express();
app.use(express.json());
app.use("/api/admin", adminRoutes);

describe("Admin API persistence", () => {
  beforeEach(async () => {
    await initDb();
  });

  afterEach(async () => {
    await closeDb();
  });

  test("persists an authenticated plan update in SQLite and reads it back through the API", async () => {
    const email = "admin-persistence@example.com";
    const user = await createUser({
      email,
      passwordHash: "unused-in-token-authentication",
      emailVerified: true,
    });
    await grantAdminByEmail(email);
    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, {
      expiresIn: "1h",
    });
    const policy = {
      ...planDefaults.registered,
      maxDestinations: 2,
      fixedNights: 3,
      canSelectStartDate: true,
    };

    const saved = await request(app)
      .put("/api/admin/plan-policies/registered")
      .set("Authorization", `Bearer ${token}`)
      .send(policy);

    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ success: true, plan: "registered", policy });

    const row = await new Promise((resolve, reject) => {
      getDb().get(
        "SELECT policy_json FROM plan_policies WHERE plan = ?",
        ["registered"],
        (error, result) => (error ? reject(error) : resolve(result)),
      );
    });
    expect(JSON.parse(row.policy_json)).toEqual(policy);

    await initDb();

    const loaded = await request(app)
      .get("/api/admin/plan-policies")
      .set("Authorization", `Bearer ${token}`);

    expect(loaded.status).toBe(200);
    expect(loaded.body).toEqual({
      success: true,
      policies: { ...planDefaults, registered: policy },
    });
  });
});
