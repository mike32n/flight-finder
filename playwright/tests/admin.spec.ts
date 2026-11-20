import { test } from "@playwright/test";

import Env from "../utils/env";
import CommonPage from "../pages/common.page";
import AuthPage from "../pages/auth.page";
import AdminPage from "../pages/admin.page";
import FlightFinderPage from "../pages/flight-finder.page";

const planDefaults = require("../../config/planDefaults");

test.describe("Administration", () => {
  let common: CommonPage;
  let auth: AuthPage;
  let admin: AdminPage;
  let flightFinder: FlightFinderPage;

  test.beforeEach(async ({ page }) => {
    common = new CommonPage(page);
    auth = new AuthPage(page);
    admin = new AdminPage(page);
    flightFinder = new FlightFinderPage(page);
  });

  test("TC-ADMIN-01 | should redirect to search without calling the admin API when signed out", async () => {
    await admin.mockPoliciesResponse(200, {});

    await common.openPage(`${Env.test}admin.html`);

    await common.expectURL(Env.test);
    await common.expectVisible(auth.loginButton);
    await common.expectHidden(admin.content);

    await admin.expectRequestCount(0);
  });

  test("TC-ADMIN-02 | should display all plan policies using an authenticated request", async () => {
    await admin.setAuthToken();

    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });

    await common.openPage(`${Env.test}admin.html`);

    await common.expectVisible(admin.heading);
    await common.expectVisible(admin.content);
    await common.expectHidden(admin.status);

    await common.expectText(admin.columnHeaders, [
      "Setting",
      "Anonymous",
      "Registered",
      "Premium",
    ]);

    await common.expectValue(
      admin.getPolicyControl("Maximum destinations", "anonymous"),
      "1",
    );

    await common.expectChecked(
      admin.getPolicyControl("Choose departure airport", "registered"),
    );

    await common.expectChecked(
      admin.getPolicyControl("Choose search start date", "premium"),
    );

    await common.expectValue(
      admin.getPolicyControl("Fixed weekday (when locked)", "anonymous"),
      "6",
    );

    await admin.expectRequestCount(1);
    await admin.expectAuthorizationHeader("Bearer admin-ui-test-token");
  });

  test("TC-ADMIN-03-401 | should clear the rejected token and redirect to search", async () => {
    await admin.setAuthToken();
    await admin.seedPrivateSearchData();
    // A subsequent /me request must not hide a token-reseeding regression.
    await auth.mockCurrentUserFailure(500);
    await admin.mockPoliciesResponse(401, {
      success: false,
    });

    await common.openPage(`${Env.test}admin.html`);

    await common.expectURL(Env.test);
    await common.expectVisible(auth.loginButton);
    await auth.expectAuthTokenRemoved();
    await common.expectHidden(admin.content);
    await flightFinder.expectPrivateSearchDataRemoved();
    await flightFinder.expectSearchAccessStatusHidden();
    await flightFinder.expectOnlySessionExpirationError();

    await admin.expectRequestCount(1);
  });

  test("TC-ADMIN-03-403 | should deny administration without ending the session", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(403, {
      success: false,
    });

    await common.openPage(`${Env.test}admin.html`);

    await common.expectURL(`${Env.test}admin.html`);
    await common.expectText(admin.status, "Admin access required.");
    await common.expectHidden(admin.content);
    await auth.expectAuthTokenPresent();

    await admin.expectRequestCount(1);
  });

  test("TC-ADMIN-04 | should show a loading error when the server fails", async () => {
    await admin.setAuthToken();

    await admin.mockPoliciesResponse(500, {
      success: false,
    });

    await common.openPage(`${Env.test}admin.html`);

    await common.expectText(
      admin.status,
      "Plan policies could not be loaded. Please reload to try again.",
    );
    await common.expectHidden(admin.content);
  });

  test("TC-ADMIN-05 | should reject an incomplete policy response", async () => {
    await admin.setAuthToken();

    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: {},
    });

    await common.openPage(`${Env.test}admin.html`);

    await common.expectText(
      admin.status,
      "Plan policies could not be loaded. Please reload to try again.",
    );
    await common.expectHidden(admin.content);
  });

  test("TC-ADMIN-06 | should save the selected plan with numeric and boolean values", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });
    await admin.mockSaveResponse();

    await common.openPage(`${Env.test}admin.html`);
    await common.expectVisible(admin.content);

    await common.fill(
      admin.getPolicyControl("Maximum destinations", "registered"),
      "1",
    );

    await common.setChecked(
      admin.getPolicyControl("Choose search start date", "registered"),
      true,
    );

    await common.click(admin.getSaveButton("registered"));

    await common.expectText(admin.getSaveStatus("registered"), "Saved.");
    await common.expectEnabled(admin.getSaveButton("registered"));

    await admin.expectSavedPolicy("registered", {
      ...planDefaults.registered,
      maxDestinations: 1,
      canSelectStartDate: true,
    });

    await admin.expectSaveRequestCount(1);
  });

  test("TC-ADMIN-07 | should retain edited values after a server validation error", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });

    const message = "Invalid policy for registered: Invalid maxDestinations";

    await admin.mockSaveResponse(400, {
      success: false,
      message,
    });

    await common.openPage(`${Env.test}admin.html`);
    await common.expectVisible(admin.content);

    await common.fill(
      admin.getPolicyControl("Maximum destinations", "registered"),
      "5",
    );

    await common.click(admin.getSaveButton("registered"));

    await common.expectText(admin.getSaveStatus("registered"), message);

    await common.expectValue(
      admin.getPolicyControl("Maximum destinations", "registered"),
      "5",
    );

    await common.expectEnabled(admin.getSaveButton("registered"));
    await admin.expectSaveRequestCount(1);
    await admin.expectSavedPolicy("registered", {
      ...planDefaults.registered,
      maxDestinations: 5,
    });
  });

  test("TC-ADMIN-08 | should hide configuration when admin access is revoked before saving", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });
    await admin.mockSaveResponse(403, {
      success: false,
      message: "Admin access required.",
    });

    await common.openPage(`${Env.test}admin.html`);
    await common.expectVisible(admin.content);

    await common.click(admin.getSaveButton("registered"));

    await common.expectText(admin.status, "Admin access required.");
    await common.expectHidden(admin.content);
  });

  test("TC-ADMIN-09 | should allow retry after a save failure", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });
    await admin.mockSaveResponse(500, {
      success: false,
    });

    await common.openPage(`${Env.test}admin.html`);
    await common.expectVisible(admin.content);

    await common.click(admin.getSaveButton("premium"));

    await common.expectText(
      admin.getSaveStatus("premium"),
      "Changes could not be saved. Please try again.",
    );
    await common.expectEnabled(admin.getSaveButton("premium"));

    await admin.mockSaveResponse();
    await common.click(admin.getSaveButton("premium"));

    await common.expectText(admin.getSaveStatus("premium"), "Saved.");
    await admin.expectSaveRequestCount(2);
  });

  test("TC-ADMIN-10 | should redirect when the session expires before saving", async () => {
    await admin.setAuthToken();
    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });

    await admin.mockSaveResponse(401, {
      success: false,
      message: "Invalid or expired authentication token.",
    });

    await common.openPage(`${Env.test}admin.html`);
    await common.expectVisible(admin.content);

    await common.click(admin.getSaveButton("registered"));

    await common.expectURL(Env.test);
    await common.expectVisible(auth.loginButton);
    await auth.expectAuthTokenRemoved();
    await flightFinder.expectOnlySessionExpirationError();
    await flightFinder.expectSearchAccessStatusHidden();

    await admin.expectSaveRequestCount(1);
  });

  for (const entry of [
    { name: "standalone", path: "admin.html" },
    { name: "embedded", path: "#admin" },
  ]) {
    test.describe(`Numeric inputs (${entry.name})`, () => {
      test.use({ viewport: { width: 1280, height: 650 } });

      test.beforeEach(async () => {
        await admin.setAuthToken();
        await admin.mockAdminSession();
        await flightFinder.mockSearchAccess("premium");
        await admin.mockPoliciesResponse(200, {
          success: true,
          policies: planDefaults,
        });
        await admin.mockSaveResponse();
      });

      test("TC-ADMIN-11 | should apply numeric constraints and save valid boundaries", async () => {
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectNumericConstraints();

        for (const [maxDestinations, fixedNights] of [[1, 1], [5, 30]]) {
          await admin.saveNumericBoundaries(maxDestinations, fixedNights);
          await admin.expectSavedPolicy("registered", {
            ...planDefaults.registered,
            maxDestinations,
            fixedNights,
          });
        }
        await admin.expectSaveRequestCount(2);
      });

      test("TC-ADMIN-12 | should block invalid numeric values before saving", async () => {
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectNumericConstraints();
        await admin.expectInvalidNumbersBlocked();
        await admin.expectSaveRequestCount(0);
      });

      test("TC-ADMIN-13 | should preserve native keyboard numeric changes", async () => {
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectNumericConstraints();
        await admin.expectNumericKeyboardChanges();
      });

      for (const focused of [true, false]) {
        for (const layout of [
          { width: 1280, axis: "Y" },
          { width: 390, axis: "Y" },
          { width: 390, axis: "X" },
        ] as const) {
          test.describe(
            `Wheel ${focused ? "focused" : "unfocused"} ${layout.width} ${layout.axis}`,
            () => {
              test.use({ viewport: { width: layout.width, height: 650 } });

              test("TC-ADMIN-14 | should preserve values and scroll with real wheel input", async () => {
                await common.openPage(`${Env.test}${entry.path}`);
                await admin.expectNumericConstraints();
                await admin.expectWheelScrolling(
                  focused,
                  layout.width,
                  layout.axis,
                );
              });
            },
          );
        }
      }

      test.describe("Fixed nights wheel", () => {
        test.use({ viewport: { width: 1280, height: 900 } });

        test("TC-ADMIN-14-NIGHTS | should preserve focused fixed nights while scrolling", async () => {
          await common.openPage(`${Env.test}${entry.path}`);
          await admin.expectNumericConstraints();
          await admin.expectWheelScrolling(
            true,
            1280,
            "Y",
            "Fixed nights (when locked)",
          );
        });
      });

      test("TC-ADMIN-15 | should normalize wheel units and leave zoom gestures uncancelled", async () => {
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectNumericConstraints();
        await admin.expectWheelUnitsAndZoom();
      });

      test("TC-ADMIN-16 | should wait for numeric configuration before enabling Admin controls", async () => {
        const held = await admin.holdAdminConfig();
        try {
          await common.openPage(`${Env.test}${entry.path}`);
          await held.waitUntilRequested();
          await admin.expectConstraintsUnavailable();
          await common.expectText(admin.status, "Loading plan policies...");
        } finally {
          held.release();
        }
        await admin.expectNumericConstraints();
      });

      test("TC-ADMIN-17 | should obtain numeric maxima from configuration rather than frontend constants", async () => {
        await admin.mockConfigResponse(200, {
          destinations: { maxSelected: 4 },
          search: { maxNights: 12 },
        });
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectNumericConstraints(4, 12);
      });

      for (const failure of [
        { name: "HTTP error", status: 500, body: {} },
        { name: "network error", status: "network", body: undefined },
        { name: "invalid JSON", status: 200, body: "{" },
        {
          name: "missing destinations limit",
          status: 200,
          body: { search: { maxNights: 30 } },
        },
        {
          name: "missing nights limit",
          status: 200,
          body: { destinations: { maxSelected: 5 } },
        },
        {
          name: "fractional limit",
          status: 200,
          body: {
            destinations: { maxSelected: 1.5 },
            search: { maxNights: 30 },
          },
        },
        {
          name: "nonpositive limit",
          status: 200,
          body: {
            destinations: { maxSelected: 5 },
            search: { maxNights: 0 },
          },
        },
      ] as const) {
        test(`TC-ADMIN-18-${failure.name} | should prevent editing and saving without numeric limits`, async () => {
          await admin.mockConfigResponse(failure.status, failure.body);
          await common.openPage(`${Env.test}${entry.path}`);
          await common.expectText(
            admin.status,
            "Numeric input limits could not be loaded. Please reload to try again.",
          );
          await admin.expectConstraintsUnavailable();
        });
      }
    });
  }
});
