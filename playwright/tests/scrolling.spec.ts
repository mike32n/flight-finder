import { test } from "../fixtures/search-ui.fixture";

import Env from "../utils/env";
import AdminPage from "../pages/admin.page";
import AuthPage from "../pages/auth.page";
import CommonPage from "../pages/common.page";
import FlightFinderPage from "../pages/flight-finder.page";
import NavigationPage from "../pages/navigation.page";

import {
  createVerifiedAdminTestUser,
  createVerifiedTestUser,
} from "../helpers/user.helper";

const planDefaults = require("../../config/planDefaults");

test.describe("Responsive scrolling", () => {
  test("TC-SCROLL-01 | should scroll Search and Administration in the appropriate container", async ({
    page,
  }) => {
    const common = new CommonPage(page);
    const auth = new AuthPage(page);
    const admin = new AdminPage(page);
    const flightFinder = new FlightFinderPage(page);
    const navigation = new NavigationPage(page);

    await common.openPage(Env.test);
    await common.expectVisible(auth.loginButton);

    const user = await createVerifiedAdminTestUser();
    await auth.login(user.email, user.password);
    await common.expectVisible(navigation.adminLink);

    await admin.mockPoliciesResponse(200, {
      success: true,
      policies: planDefaults,
    });

    await flightFinder.mockSearchSequence([
      {
        city: "Amsterdam",
        code: "AMS",
        price: 20000,
        results: [
          { city: "Larnaca", code: "LCA", price: 21000 },
          { city: "Palma de Mallorca", code: "PMI", price: 22000 },
          { city: "Paris", code: "CDG", price: 23000 },
          { city: "Athens", code: "ATH", price: 24000 },
        ],
      },
    ]);

    await flightFinder.selectAirportByEnter("ams");
    await common.click(flightFinder.searchButton);
    await flightFinder.expectResultsFooterText("Finished");

    await navigation.expectResultsScrollbarStableAtWidth(1280);
    await navigation.expectResultsScrollbarStableAtWidth(1024);
    await navigation.expectResultsFooterFixedAndDynamic();

    for (const width of [1280, 1024, 768, 390, 360, 320]) {
      await navigation.expectResponsiveScrollingAtWidth(width, admin.matrixViewport);
    }

    await navigation.expectResponsiveScrollingAtHeight(
      900,
      admin.matrixViewport,
      false,
      false,
    );
    await navigation.expectResponsiveScrollingAtHeight(
      780,
      admin.matrixViewport,
      false,
      true,
    );
    await navigation.expectResponsiveScrollingAtHeight(
      500,
      admin.matrixViewport,
      true,
      false,
    );
  });

  test("TC-SCROLL-02 | should not grow the empty Search shell with viewport height", async ({
    page,
  }) => {
    const common = new CommonPage(page);
    const auth = new AuthPage(page);
    const navigation = new NavigationPage(page);

    await common.openPage(Env.test);
    await common.expectVisible(auth.loginButton);
    await navigation.expectEmptyResultsShellDoesNotGrowWithViewport();
  });

  test("TC-SCROLL-03 | should size the Search shell as results are added and cleared", async ({
    page,
  }) => {
    const common = new CommonPage(page);
    const auth = new AuthPage(page);
    const flightFinder = new FlightFinderPage(page);
    const navigation = new NavigationPage(page);
    const user = await createVerifiedTestUser();

    await common.openPage(Env.test);
    await flightFinder.expectAuthControlsVisible();
    await navigation.expectEmptyResultsLayoutAtWidth(1280);
    await auth.login(user.email, user.password);
    await common.expectVisible(flightFinder.logoutButton);
    await flightFinder.selectAirportByEnter("ams");

    const widths = [1280, 1024, 769];
    const emptyHeights: number[] = [];
    for (const width of widths) {
      emptyHeights.push(
        await navigation.expectEmptyResultsLayoutAtWidth(width),
      );
    }
    await navigation.expectEmptyResultsLayoutAtWidth(768);

    await navigation.expectEmptyResultsLayoutAtWidth(1280);
    await flightFinder.mockEmptySearch();
    await common.click(flightFinder.searchButton);
    await flightFinder.expectNoResults();
    await flightFinder.expectResultsFooterText("Finished");
    await navigation.expectNonCardResultsUseContentHeight();

    await flightFinder.mockSearchSequence([
      { city: "Amsterdam", code: "AMS", price: 20000 },
    ]);
    await common.click(flightFinder.searchButton);
    await flightFinder.expectResultsFooterText("Finished");

    const populatedHeights: number[] = [];
    for (let index = 0; index < widths.length; index++) {
      populatedHeights.push(
        await navigation.expectResultsGrowAtWidth(
          widths[index],
          emptyHeights[index],
        ),
      );
    }

    await common.click(flightFinder.logoutButton);
    await flightFinder.expectAuthControlsVisible();
    for (let index = 0; index < widths.length; index++) {
      await navigation.expectEmptyResultsLayoutAtWidth(
        widths[index],
        populatedHeights[index],
      );
    }
    await navigation.expectEmptyResultsLayoutAtWidth(768);
  });
});

for (const entry of [
  { name: "embedded", path: "#admin" },
  { name: "standalone", path: "admin.html" },
]) {
  test.describe(`Admin scrolling parity (${entry.name})`, () => {
    let common: CommonPage;
    let admin: AdminPage;
    let flightFinder: FlightFinderPage;
    let navigation: NavigationPage;

    test.beforeEach(async ({ page }) => {
      common = new CommonPage(page);
      admin = new AdminPage(page);
      flightFinder = new FlightFinderPage(page);
      navigation = new NavigationPage(page);
      await admin.setAuthToken();
      await admin.mockAdminSession();
      await admin.mockPoliciesResponse(200, { success: true, policies: planDefaults });
    });

    test("TC-SCROLL-04 | should match Search rail appearance in both themes", async () => {
      await flightFinder.mockSearchSequence([
        {
          city: "Amsterdam", code: "AMS", price: 20000,
          results: [
            { city: "Paris", code: "CDG", price: 21000 },
            { city: "Athens", code: "ATH", price: 22000 },
            { city: "Larnaca", code: "LCA", price: 23000 },
            { city: "Palma", code: "PMI", price: 24000 },
          ],
        },
        { city: "Amsterdam", code: "AMS", price: 20000 },
      ]);
      for (const dark of [false, true]) {
        await common.openPage(Env.test);
        if (!dark) await flightFinder.selectAirportByEnter("ams");
        await common.click(flightFinder.searchButton);
        await flightFinder.expectResultsFooterText("Finished");
        if (dark) await common.click(flightFinder.toggleThemeButton);
        const reference = await navigation.captureSearchRailAppearance();
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectDesktopMatrixAtSize(1280, 650);
        await navigation.expectRailMatchesSearch(reference, admin.scrollbar);
        await admin.expectDesktopMatrixAtSize(1280, 1400);
      }
    });

    test("TC-SCROLL-05 | should preserve native wheel and numeric control behavior", async () => {
      await common.openPage(`${Env.test}${entry.path}`);
      await admin.expectNativeMatrixWheel();
    });

    test("TC-SCROLL-06 | should share rail click, wheel, captured drag and cancellation behavior", async () => {
      await common.openPage(`${Env.test}${entry.path}`);
      await admin.expectMatrixRailInteractions();
    });

    test("TC-SCROLL-07 | should support native keyboard scrolling and Tab to offscreen controls", async () => {
      await common.openPage(`${Env.test}${entry.path}`);
      await admin.expectMatrixKeyboardAndTab();
    });

    test("TC-SCROLL-08 | should respond to content, viewport and mobile scrolling changes", async () => {
      await common.openPage(`${Env.test}${entry.path}`);
      await admin.expectMatrixResponsiveAndContentSizing();
    });

    test("TC-SCROLL-09 | should hide the rail while loading or unavailable and refresh after reload", async () => {
      const held = await admin.holdAdminConfig();
      try {
        await common.openPage(`${Env.test}${entry.path}`);
        await held.waitUntilRequested();
        await admin.expectMatrixUnavailable("Loading plan policies...");
      } finally {
        held.release();
      }
      await admin.expectDesktopMatrixAtSize(1280, 650);
      await admin.mockPoliciesResponse(500, { success: false });
      await common.reloadPage();
      await admin.expectMatrixUnavailable(
        "Plan policies could not be loaded. Please reload to try again.",
      );
      await admin.mockPoliciesResponse(200, { success: true, policies: planDefaults });
      await common.reloadPage();
      await admin.expectDesktopMatrixAtSize(1280, 650);
    });

    if (entry.name === "embedded") {
      test("TC-SCROLL-10 | should refresh retained geometry without duplicate listeners or policy loads", async () => {
        await common.openPage(`${Env.test}${entry.path}`);
        await admin.expectDesktopMatrixAtSize(1280, 650);
        await common.fill(
          admin.getPolicyControl("Maximum destinations", "registered"), "2",
        );
        await navigation.expectAdminScrollingAfterRepeatedNavigation(
          admin.matrixViewport, admin.scrollbar,
        );
        await common.expectValue(
          admin.getPolicyControl("Maximum destinations", "registered"), "2",
        );
        await admin.expectRequestCount(1);
      });
    }
  });
}
