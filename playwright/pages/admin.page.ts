import { Locator, Page, Route, expect, test } from "@playwright/test";
import Env from "../utils/env";
import CommonPage from "./common.page";

type PlanName = "anonymous" | "registered" | "premium";

type SaveRequest = {
  plan: string | undefined;
  policy: unknown;
  authorization: string | undefined;
};

type SaveResponse = {
  status?: number | "network";
  body?: unknown;
};

const planColumns: Record<PlanName, number> = {
  anonymous: 0,
  registered: 1,
  premium: 2,
};

export default class AdminPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly status: Locator;
  readonly content: Locator;
  readonly matrixViewport: Locator;
  readonly scrollbar: Locator;
  readonly scrollbarThumb: Locator;
  readonly policyHeader: Locator;
  readonly table: Locator;
  readonly columnHeaders: Locator;
  readonly policyRows: Locator;
  readonly saveButton: Locator;
  readonly saveStatus: Locator;
  readonly actions: Locator;

  private requestCount = 0;
  private saveRequestCount = 0;
  private authorizationHeader: string | undefined;
  private saveRequests: SaveRequest[] = [];

  constructor(page: Page) {
    this.page = page;

    this.heading = page.getByRole("heading", { level: 1 });

    this.status = page.locator("#admin-status");
    this.content = page.locator("#admin-content");
    this.matrixViewport = page.locator("#admin-matrix");
    this.scrollbar = page.locator("#admin-scrollbar");
    this.scrollbarThumb = page.locator("#admin-scrollbar-thumb");
    this.policyHeader = page.locator("#admin-policy-header");
    this.table = page.locator("#plan-policies-table");
    this.columnHeaders = this.table.locator("thead th");
    this.policyRows = this.table.locator("tbody tr");
    this.saveButton = page.locator("#save-policies");
    this.saveStatus = page.locator("#policy-save-status");
    this.actions = page.locator("#admin-actions");
  }

  async setAuthToken(token = "admin-ui-test-token"): Promise<void> {
    const setupUrl = new URL("/__playwright__/auth-setup", Env.test).href;

    await this.page.route(setupUrl, async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Test setup</title>",
      });
    });

    try {
      await this.page.goto(setupUrl);

      await this.page.evaluate((value: string) => {
        localStorage.setItem("authToken", value);
      }, token);
    } finally {
      await this.page.unroute(setupUrl);
    }
  }

  private async protectedLayout() {
    return this.policyHeader.evaluate((header) => {
      const button = document.getElementById("save-policies");
      const feedback = document.getElementById("policy-save-status");
      if (!button || !feedback) throw new Error("Save header is missing");
      const bounds = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      return {
        header: bounds(header),
        button: bounds(button),
        feedback: bounds(feedback),
        documentScroll: window.scrollY,
      };
    });
  }

  async expectDesktopMatrixAtSize(width: number, height: number): Promise<void> {
    await this.page.setViewportSize({ width, height });
    await expect(this.content).toBeVisible();
    await expect(this.matrixViewport).toHaveAttribute("role", "region");
    await expect(this.matrixViewport).toHaveAccessibleName("Plan policy matrix");
    await expect(this.matrixViewport).toHaveAttribute("tabindex", "0");
    await expect(this.scrollbar).toHaveAttribute("aria-hidden", "true");
    await expect(this.scrollbar).toHaveAttribute("data-has-content", "true");
    await expect.poll(() => this.matrixViewport.evaluate((viewport) => {
      const table = document.getElementById("plan-policies-table");
      const shell = document.getElementById("app-shell") ??
        document.querySelector("main.admin-container");
      const rail = document.getElementById("admin-scrollbar");
      if (!table || !shell || !rail) throw new Error("Matrix layout is missing");
      const shellStyle = getComputedStyle(shell);
      const style = getComputedStyle(viewport);
      const naturalHeight = table.getBoundingClientRect().height +
        parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      const available = window.innerHeight -
        parseFloat(shellStyle.marginTop) - parseFloat(shellStyle.marginBottom) -
        (viewport.getBoundingClientRect().top - shell.getBoundingClientRect().top) -
        parseFloat(shellStyle.paddingBottom);
      const expected = Math.max(120, Math.min(naturalHeight, available));
      return Math.abs(viewport.getBoundingClientRect().height - expected) <= 1 &&
        rail.clientHeight === viewport.clientHeight &&
        rail.dataset.active === String(viewport.scrollHeight > viewport.clientHeight + 1);
    })).toBe(true);
    await this.expectMatrixGeometry();
    if (await this.page.evaluate(() => CSS.supports("overscroll-behavior-y", "contain"))) {
      await expect(this.matrixViewport).toHaveCSS("overscroll-behavior-y", "contain");
    }
    const outside = await this.matrixViewport.evaluate((viewport) => {
      const header = document.getElementById("admin-policy-header");
      return header !== null && !viewport.contains(header);
    });
    expect(outside).toBe(true);
  }

  async expectMatrixGeometry(): Promise<void> {
    await expect.poll(() => this.scrollbar.evaluate((rail) => {
      const viewport = document.getElementById("admin-matrix");
      const thumb = rail.firstElementChild;
      if (!viewport || !thumb) throw new Error("Matrix scrollbar is missing");
      const active = viewport.scrollHeight > viewport.clientHeight + 1;
      const expectedHeight = active
        ? rail.clientHeight * viewport.clientHeight / viewport.scrollHeight
        : 0;
      const expectedTop = active
        ? viewport.scrollTop / (viewport.scrollHeight - viewport.clientHeight) *
          (rail.clientHeight - expectedHeight)
        : 0;
      const thumbBounds = thumb.getBoundingClientRect();
      const trackBounds = rail.getBoundingClientRect();
      return Math.abs(thumbBounds.height - expectedHeight) < 0.1 &&
        Math.abs(thumbBounds.top - trackBounds.top - expectedTop) < 0.1;
    })).toBe(true);
    const layout = await this.matrixViewport.evaluate((viewport) => {
      const rail = document.getElementById("admin-scrollbar");
      if (!rail) throw new Error("Matrix rail is missing");
      const bounds = viewport.getBoundingClientRect();
      const track = rail.getBoundingClientRect();
      return {
        gap: track.left - bounds.right,
        topGap: track.top - bounds.top,
        width: track.width,
        nativeScrollbar: getComputedStyle(viewport).scrollbarWidth,
      };
    });
    expect(layout.gap).toBeCloseTo(0, 0);
    expect(layout.topGap).toBeCloseTo(0, 0);
    expect(layout.width).toBe(12);
    expect(layout.nativeScrollbar).toBe("none");
  }

  async expectNativeMatrixWheel(): Promise<void> {
    await this.expectDesktopMatrixAtSize(1280, 650);
    await this.matrixViewport.evaluate((viewport) => { viewport.scrollTop = 0; });
    const before = await this.protectedLayout();
    for (const [x, y] of [[0, 100], [0, 7], [0, 7], [0, 7], [0, 7], [0, 7], [20, 40]]) {
      const position = await this.matrixViewport.evaluate((viewport) => viewport.scrollTop);
      await this.observeWheel(this.matrixViewport);
      await this.matrixViewport.hover();
      await this.page.mouse.wheel(x, y);
      await expect(this.matrixViewport).toHaveAttribute("data-wheel-trusted", "true");
      await expect(this.matrixViewport).toHaveAttribute("data-wheel-prevented", "false");
      await expect.poll(() => this.matrixViewport.evaluate((viewport) => viewport.scrollTop))
        .toBeGreaterThan(position);
    }
    expect(await this.protectedLayout()).toEqual(before);
    await this.expectMatrixGeometry();
    await this.expectWheelScrolling(true, 1280);
    await this.expectWheelScrolling(false, 1280);
  }

  async expectMatrixKeyboardAndTab(): Promise<void> {
    await this.expectDesktopMatrixAtSize(1280, 650);
    await this.matrixViewport.evaluate((viewport) => { viewport.scrollTop = 0; });
    await this.matrixViewport.focus();
    const before = await this.protectedLayout();
    const position = () => this.matrixViewport.evaluate((viewport) => viewport.scrollTop);
    const maximum = await this.matrixViewport.evaluate(
      (viewport) => viewport.scrollHeight - viewport.clientHeight,
    );
    await this.page.keyboard.press("PageDown");
    await expect.poll(position).toBeGreaterThan(0);
    await expect(this.matrixViewport).toBeFocused();
    await this.page.keyboard.press("End");
    await expect.poll(position).toBe(maximum);
    await this.page.keyboard.press("PageUp");
    await expect.poll(position).toBeLessThan(maximum);
    await this.page.keyboard.press("Home");
    await expect.poll(position).toBe(0);
    await this.page.keyboard.press("ArrowDown");
    await expect.poll(position).toBeGreaterThan(0);
    await this.page.keyboard.press("Home");
    await expect.poll(position).toBe(0);
    await expect(this.matrixViewport).toBeFocused();
    const controls = this.matrixViewport.locator("input, select");
    for (let index = 0; index < await controls.count(); index++) {
      await this.page.keyboard.press("Tab");
      await expect(controls.nth(index)).toBeFocused();
    }
    await expect.poll(position).toBeGreaterThan(0);
    const lastControl = controls.last();
    await expect.poll(() => lastControl.evaluate((control) => {
      const viewport = document.getElementById("admin-matrix");
      if (!viewport) throw new Error("Matrix viewport is missing");
      const outer = viewport.getBoundingClientRect();
      const inner = control.getBoundingClientRect();
      return inner.top >= outer.top && inner.bottom <= outer.bottom;
    })).toBe(true);
    expect(await this.protectedLayout()).toEqual(before);
    await this.expectMatrixGeometry();
  }

  async expectMatrixRailInteractions(): Promise<void> {
    await this.expectDesktopMatrixAtSize(1280, 650);
    const position = () => this.matrixViewport.evaluate((viewport) => viewport.scrollTop);
    const reset = async () => {
      await this.matrixViewport.evaluate((viewport) => { viewport.scrollTop = 0; });
      await this.expectMatrixGeometry();
    };
    await reset();
    await this.matrixViewport.focus();
    const before = await this.protectedLayout();
    const maximum = await this.matrixViewport.evaluate(
      (viewport) => viewport.scrollHeight - viewport.clientHeight,
    );
    await this.scrollbar.hover();
    await this.page.mouse.wheel(0, 100);
    await expect.poll(position).toBe(Math.min(100, maximum));
    await reset();
    const railBounds = await this.scrollbar.boundingBox();
    if (!railBounds) throw new Error("Matrix rail is not measurable");
    await this.scrollbar.click({ position: { x: 6, y: railBounds.height - 2 } });
    await expect.poll(position).toBe(maximum);
    await expect(this.matrixViewport).toBeFocused();
    await this.expectMatrixGeometry();
    await reset();

    await this.scrollbar.evaluate((rail) => {
      rail.addEventListener("pointerdown", (event) => {
        rail.dataset.pointerId = String(event.pointerId);
      });
      for (const type of ["gotpointercapture", "lostpointercapture"]) {
        rail.addEventListener(type, (event) => {
          rail.dataset[type] = String(event.isTrusted);
        });
      }
    });
    const startDrag = async () => {
      const bounds = await this.scrollbarThumb.boundingBox();
      if (!bounds) throw new Error("Matrix thumb is not measurable");
      await this.scrollbar.evaluate((rail) => {
        delete rail.dataset.gotpointercapture;
        delete rail.dataset.lostpointercapture;
      });
      await this.page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 2);
      await this.page.mouse.down();
      return bounds;
    };
    let thumbBounds = await startDrag();
    await this.page.mouse.move(thumbBounds.x + 40, thumbBounds.y + 42);
    await expect(this.scrollbar).toHaveAttribute("data-gotpointercapture", "true");
    await expect.poll(position).toBeGreaterThan(0);
    await this.page.mouse.up();
    await expect(this.scrollbar).toHaveAttribute("data-lostpointercapture", "true");
    await this.expectMatrixGeometry();
    await reset();

    thumbBounds = await startDrag();
    await this.page.mouse.move(thumbBounds.x + 3, thumbBounds.y + 12);
    await expect(this.scrollbar).toHaveAttribute("data-gotpointercapture", "true");
    await this.scrollbar.evaluate((rail) => {
      const pointerId = Number(rail.dataset.pointerId);
      if (!rail.hasPointerCapture(pointerId)) throw new Error("Pointer was not captured");
      rail.releasePointerCapture(pointerId);
    });
    const cancelledPosition = await position();
    await this.page.mouse.move(thumbBounds.x + 3, thumbBounds.y + 60);
    await expect(this.scrollbar).toHaveAttribute("data-lostpointercapture", "true");
    await this.page.mouse.up();
    expect(await position()).toBe(cancelledPosition);

    await reset();
    thumbBounds = await startDrag();
    await this.page.mouse.move(thumbBounds.x + 3, thumbBounds.y + 12);
    await expect(this.scrollbar).toHaveAttribute("data-gotpointercapture", "true");
    await this.scrollbar.dispatchEvent("pointercancel", {
      pointerId: Number(await this.scrollbar.getAttribute("data-pointer-id")),
    });
    const pointerCancelledPosition = await position();
    await this.page.mouse.move(thumbBounds.x + 3, thumbBounds.y + 60);
    await this.page.mouse.up();
    expect(await position()).toBe(pointerCancelledPosition);
    expect(await this.protectedLayout()).toEqual(before);

    await reset();
    thumbBounds = await startDrag();
    await this.page.mouse.move(thumbBounds.x + 3, thumbBounds.y + 12);
    await expect(this.scrollbar).toHaveAttribute("data-gotpointercapture", "true");
    await this.page.setViewportSize({ width: 768, height: 650 });
    await expect(this.scrollbar).toBeHidden();
    await this.page.mouse.up();
    await expect.poll(() => this.scrollbar.evaluate((rail) =>
      rail.hasPointerCapture(Number(rail.dataset.pointerId)),
    )).toBe(false);
    await this.expectDesktopMatrixAtSize(1280, 650);
    await reset();
    await this.page.mouse.move(railBounds.x + 6, railBounds.y + 60);
    expect(await position()).toBe(0);
  }

  async expectMatrixResponsiveAndContentSizing(): Promise<void> {
    for (const [width, height] of [[1280, 1400], [1024, 900], [1280, 500], [1280, 360], [769, 650]]) {
      await this.expectDesktopMatrixAtSize(width, height);
      const before = await this.protectedLayout();
      await this.matrixViewport.evaluate((viewport) => {
        viewport.scrollTop = viewport.scrollHeight;
      });
      await this.expectMatrixGeometry();
      expect(await this.protectedLayout()).toEqual(before);
    }
    for (const width of [768, 390, 320]) {
      await this.page.setViewportSize({ width, height: 650 });
      await expect(this.scrollbar).toBeHidden();
      await expect.poll(() => this.matrixViewport.evaluate((viewport) =>
        viewport.scrollHeight - viewport.clientHeight,
      )).toBeLessThanOrEqual(1);
      await this.matrixViewport.evaluate((viewport) => {
        viewport.scrollTop = 100;
        window.scrollTo(0, 0);
      });
      // Start a fresh gesture rather than reuse Firefox's axis-latched wheel target.
      await this.matrixViewport.click({ position: { x: 10, y: 10 } });
      await this.matrixViewport.hover();
      const documentPosition = await this.page.evaluate(() => window.scrollY);
      const documentMaximum = await this.page.evaluate(() =>
        document.documentElement.scrollHeight - document.documentElement.clientHeight,
      );
      expect(documentMaximum).toBeGreaterThan(0);
      const delta = documentPosition < documentMaximum / 2 ? 100 : -100;
      await this.observeWheel(this.matrixViewport);
      await this.page.mouse.wheel(0, delta);
      await expect(this.matrixViewport).toHaveAttribute("data-wheel-trusted", "true");
      await expect.poll(() => this.page.evaluate(() => window.scrollY))
        .not.toBe(documentPosition);
      expect(await this.matrixViewport.evaluate((viewport) => viewport.scrollTop)).toBe(0);
      if (width < 768) {
        await this.matrixViewport.evaluate((viewport) => { viewport.scrollLeft = 0; });
        await this.matrixViewport.click({ position: { x: 10, y: 10 } });
        await this.matrixViewport.hover();
        await this.observeWheel(this.matrixViewport);
        await this.page.mouse.wheel(100, 0);
        await expect(this.matrixViewport).toHaveAttribute("data-wheel-trusted", "true");
        await expect(this.matrixViewport).toHaveAttribute("data-wheel-prevented", "false");
        await expect.poll(() => this.matrixViewport.evaluate((viewport) => viewport.scrollLeft))
          .toBeGreaterThan(0);
      }
    }
    await this.page.evaluate(() => window.scrollTo(0, 0));
    await this.expectDesktopMatrixAtSize(1280, 1400);
    const originalHeight = await this.table.evaluate((table) => table.getBoundingClientRect().height);
    await this.policyRows.first().evaluate((row) => { row.style.height = "300px"; });
    await expect.poll(() => this.table.evaluate((table) => table.getBoundingClientRect().height))
      .toBeGreaterThan(originalHeight);
    await this.expectDesktopMatrixAtSize(1280, 1400);
    await this.expectDesktopMatrixAtSize(1280, 650);
    await this.policyRows.first().evaluate((row) => { row.style.removeProperty("height"); });
    await expect.poll(() => this.table.evaluate((table) => table.getBoundingClientRect().height))
      .toBe(originalHeight);
    await this.expectDesktopMatrixAtSize(1280, 1400);
  }

  async expectMatrixUnavailable(message: string): Promise<void> {
    await expect(this.status).toHaveText(message);
    await expect(this.content).toBeHidden();
    await expect(this.policyRows).toHaveCount(0);
    await expect(this.scrollbar).toHaveAttribute("data-active", "false");
    await expect(this.saveButton).toBeDisabled();
  }

  async expectMatrixNavigationRecovery(): Promise<void> {
    const common = new CommonPage(this.page);
    await this.expectDesktopMatrixAtSize(1280, 650);
    const adminUrl = this.page.url();
    const control = this.getPolicyControl("Maximum destinations", "registered");
    const persistedValue = await control.inputValue();
    await control.fill(persistedValue === "1" ? "2" : "1");
    await expect(this.saveButton).toBeEnabled();
    await common.openLocalDocument(
      "/reset-password.html",
      "/api/auth/reset-password/reset-password.html",
    );
    const [response] = await Promise.all([
      this.page.waitForResponse((response) =>
        response.url().endsWith("/api/admin/plan-policies") &&
        response.request().method() === "GET",
      ),
      this.page.goBack({ waitUntil: "load" }),
    ]);
    await expect(this.page).toHaveURL(adminUrl);
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    const data: {
      success: boolean;
      policies: { registered: { maxDestinations: number } };
    } = await response.json();
    expect(data.success).toBe(true);
    expect(String(data.policies.registered.maxDestinations)).toBe(persistedValue);
    await expect(control).toHaveValue(String(data.policies.registered.maxDestinations));
    await expect(this.saveButton).toBeDisabled();
    await this.expectDesktopMatrixAtSize(1280, 650);
    await this.expectMatrixRailInteractions();
  }

  async expectMatrixBFCacheRoundTrip(): Promise<void> {
    const common = new CommonPage(this.page);
    await this.expectDesktopMatrixAtSize(1280, 650);
    await common.observeBFCacheLifecycle();
    const marker = await this.page.evaluate(() => window.flightFinderBFCacheProbe?.marker);
    if (!marker) throw new Error("BFCache marker was not installed");
    await common.openLocalDocument(
      "/reset-password.html",
      "/api/auth/reset-password/reset-password.html",
    );
    const [response] = await Promise.all([
      this.page.waitForResponse((response) =>
        response.url().endsWith("/api/admin/plan-policies") &&
        response.request().method() === "GET",
      ),
      this.page.goBack({ waitUntil: "commit" }),
    ]);
    await expect.poll(() => this.page.evaluate((marker) => {
      const probe = window.flightFinderBFCacheProbe;
      return {
        originalDocumentSurvived: probe?.marker === marker,
        trustedPagehide: probe?.pagehide?.trusted === true,
        persistedPagehide: probe?.pagehide?.persisted === true,
        trustedPageshow: probe?.pageshow?.trusted === true,
        persistedPageshow: probe?.pageshow?.persisted === true,
      };
    }, marker), {
      message: "Admin must restore the original document with trusted, persisted lifecycle events",
    }).toEqual({
      originalDocumentSurvived: true,
      trustedPagehide: true,
      persistedPagehide: true,
      trustedPageshow: true,
      persistedPageshow: true,
    });
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    await expect.poll(() => this.page.evaluate((url) => {
      const restoredAt = window.flightFinderBFCacheProbe?.pageshow?.timestamp;
      return restoredAt !== undefined && performance.getEntriesByName(url, "resource")
        .some((entry) => entry.startTime >= restoredAt);
    }, response.url())).toBe(true);
    await this.expectDesktopMatrixAtSize(1280, 650);
    await this.expectMatrixRailInteractions();
  }

  async seedPrivateSearchData(): Promise<void> {
    await this.page.evaluate(() => {
      sessionStorage.setItem(
        "flightFinder.lastSearch.v1",
        JSON.stringify({ ownerUserId: 42 }),
      );
    });
  }

  async mockAdminSession(): Promise<void> {
    await this.page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        json: {
          success: true,
          user: {
            id: 1,
            email: "admin@example.com",
            plan: "premium",
            isAdmin: true,
            smartFlexPreference: true,
            smartFlexPreferenceVersion: 0,
          },
        },
      });
    });
  }

  async mockConfigResponse(
    status: number | "network",
    body?: unknown,
  ): Promise<void> {
    await this.page.route("**/config", async (route) => {
      if (status === "network") {
        await route.abort("failed");
        return;
      }

      await route.fulfill({
        status,
        contentType: "application/json",
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    });
  }

  async holdAdminConfig(): Promise<{
    waitUntilRequested: () => Promise<void>;
    release: () => void;
  }> {
    let requested = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await this.page.route("**/config", async (route) => {
      if (this.requestCount > 0) {
        requested = true;
        await gate;
      }
      await route.continue();
    });

    return {
      waitUntilRequested: async () => {
        await expect.poll(() => requested).toBe(true);
      },
      release,
    };
  }

  async mockPoliciesResponse(status: number, body: unknown): Promise<void> {
    await this.page.route("**/api/admin/plan-policies", async (route) => {
      this.requestCount++;
      this.authorizationHeader = route.request().headers().authorization;

      await route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });
  }

  async mockSaveResponse(status = 200, body?: unknown): Promise<void> {
    await this.mockSaveResponses([{ status, body }]);
  }

  private recordSaveRequest(route: Route): SaveRequest {
    const request = {
      plan: new URL(route.request().url()).pathname.split("/").pop(),
      policy: route.request().postDataJSON(),
      authorization: route.request().headers().authorization,
    };
    this.saveRequestCount++;
    this.saveRequests.push(request);
    return request;
  }

  private async fulfillSave(
    route: Route,
    request: SaveRequest,
    response: SaveResponse,
  ): Promise<void> {
    if (response.status === "network") {
      await route.abort("failed");
      return;
    }
    await route.fulfill({
      status: response.status ?? 200,
      contentType: "application/json",
      body: JSON.stringify(
        response.body === undefined
          ? { success: true, plan: request.plan, policy: request.policy }
          : response.body,
      ),
    });
  }

  async mockSaveResponses(responses: SaveResponse[]): Promise<void> {
    let index = 0;
    await this.page.route("**/api/admin/plan-policies/*", async (route) => {
      const request = this.recordSaveRequest(route);
      await this.fulfillSave(
        route,
        request,
        responses[Math.min(index++, responses.length - 1)],
      );
    });
  }

  async holdNextSave(response: SaveResponse = {}): Promise<{
    waitUntilRequested: () => Promise<void>;
    release: () => void;
    waitUntilFinished: () => Promise<void>;
  }> {
    let requested = false;
    let finished = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await this.page.route("**/api/admin/plan-policies/*", async (route) => {
      if (requested) {
        await route.fallback();
        return;
      }
      const request = this.recordSaveRequest(route);
      requested = true;
      await gate;
      await this.fulfillSave(route, request, response);
      finished = true;
    });
    return {
      waitUntilRequested: async () => {
        await expect.poll(() => requested).toBe(true);
      },
      release,
      waitUntilFinished: async () => {
        await expect.poll(() => finished).toBe(true);
        await this.page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
      },
    };
  }

  getPolicyCell(setting: string, plan: PlanName): Locator {
    const column = planColumns[plan];

    return this.policyRows
      .filter({
        has: this.page.getByRole("rowheader", {
          name: setting,
          exact: true,
        }),
      })
      .getByRole("cell")
      .nth(column);
  }

  getPolicyControl(setting: string, plan: PlanName): Locator {
    return this.getPolicyCell(setting, plan).locator("input, select");
  }

  async selectWeekday(plan: PlanName, value: string): Promise<void> {
    await this.getPolicyControl("Fixed weekday (when locked)", plan).selectOption(
      value,
    );
  }

  async saveWithKeyboard(): Promise<void> {
    await this.saveButton.press("Enter");
  }

  async expectRequestCount(count: number): Promise<void> {
    await expect.poll(() => this.requestCount).toBe(count);
  }

  async expectAuthorizationHeader(value: string): Promise<void> {
    expect(this.authorizationHeader).toBe(value);
  }

  async expectSavedPolicy(
    plan: PlanName,
    policy: unknown,
    token = "admin-ui-test-token",
  ): Promise<void> {
    expect(this.saveRequests[this.saveRequests.length - 1]).toEqual({
      plan,
      policy,
      authorization: `Bearer ${token}`,
    });
  }

  async expectSaveRequestCount(count: number): Promise<void> {
    await expect.poll(() => this.saveRequestCount).toBe(count);
  }

  async expectSavedPlans(plans: PlanName[]): Promise<void> {
    await expect
      .poll(() => this.saveRequests.map((request) => request.plan))
      .toEqual(plans);
  }

  async expectNoChanges(): Promise<void> {
    await expect(this.saveButton).toBeDisabled();
    await this.page.locator("#policy-form").evaluate((form) => {
      if (!(form instanceof HTMLFormElement)) throw new Error("Missing form");
      form.requestSubmit();
    });
    await expect(this.saveButton).toBeDisabled();
  }

  async expectSaveFeedback(
    message: string,
    state: "error",
  ): Promise<void> {
    await expect(this.saveStatus).toHaveText(message);
    await expect(this.saveStatus).toHaveAttribute("data-state", state);
    await expect(this.saveStatus).toBeVisible();
    await expect(this.saveButton).toHaveText("Save");
    await expect(this.saveButton).toBeEnabled();
  }

  async expectSaveComplete(): Promise<void> {
    await expect(this.content.locator("input, select").first()).toBeEnabled();
    await expect(this.saveButton).toBeDisabled();
    await expect(this.saveButton).toHaveText("Saved");
    await expect(this.saveButton).toHaveAccessibleName("Saved");
    await this.expectFeedbackCleared();
    await expect(
      this.page.locator(
        '#admin-policy-header [role="status"]:visible, #admin-policy-header [role="alert"]:visible',
      ),
    ).toHaveText([""]);
  }

  async expectFeedbackCleared(): Promise<void> {
    await expect(this.saveStatus).toHaveText("");
    await expect(this.saveStatus).not.toHaveAttribute("data-state", /.+/);
  }

  async expectSavedLabelWithoutLayoutShift(): Promise<void> {
    await expect(this.content).toBeVisible();
    await expect(this.saveButton).toHaveText("Save");
    await expect(this.saveButton).toBeDisabled();
    const measure = () => this.saveButton.evaluate((button) => {
      const header = document.getElementById("admin-policy-header");
      const content = document.getElementById("admin-matrix");
      const grid = document.querySelector(".admin-table-wrapper");
      const label = button.querySelector(".admin-save-label");
      if (!header || !content || !grid || !label) {
        throw new Error("Missing Admin layout");
      }
      const bounds = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(label);
      const textBounds = text.getBoundingClientRect();
      return {
        buttonWidth: bounds.width,
        buttonHeight: bounds.height,
        buttonLeft: bounds.left,
        buttonTop: bounds.top,
        headerHeight: header.getBoundingClientRect().height,
        gridTop: grid.getBoundingClientRect().top,
        pageScroll: document.scrollingElement!.scrollTop,
        contentScroll: content.scrollTop,
        labelFits: textBounds.left >= bounds.left && textBounds.right <= bounds.right,
      };
    });
    for (const plan of ["registered", "premium"] as const) {
      const control = this.getPolicyControl("Maximum destinations", plan);
      await control.fill("2");
      await expect(this.saveButton).toHaveText("Save");
      await expect(this.saveButton).toBeEnabled();
      await this.matrixViewport.evaluate((content) => {
        const scroller = window.innerWidth > 768
          ? content
          : document.scrollingElement!;
        scroller.scrollTop = 20;
      });
      const before = await measure();
      expect(before.pageScroll + before.contentScroll).toBeGreaterThan(0);
      expect(before.labelFits).toBe(true);
      const held = await this.holdNextSave();
      try {
        await this.saveButton.click();
        await held.waitUntilRequested();
        await this.expectSaving(plan === "registered" ? "Registered" : "Premium");
        expect(await measure()).toEqual(before);
      } finally {
        held.release();
      }
      await held.waitUntilFinished();
      await this.expectSaveComplete();
      expect(await measure()).toEqual(before);
      await control.fill("3");
      await expect(this.saveButton).toHaveText("Save");
      await expect(this.saveButton).toHaveAccessibleName("Save");
      await expect(this.saveButton).toBeEnabled();
      await this.expectFeedbackCleared();
      expect(await measure()).toEqual(before);
      await control.fill("2");
      await expect(this.saveButton).toHaveText("Save");
      await this.expectNoChanges();
      expect(await measure()).toEqual(before);
    }
    await this.expectSavedPlans(["registered", "premium"]);
  }

  async expectStableFeedbackStates(): Promise<void> {
    const snapshots: {
      state: string;
      headerHeight: number;
      actionsHeight: number;
      gridTop: number;
      pageScroll: number;
      contentScroll: number;
      feedback: string;
      feedbackState: string | undefined;
      feedbackHeight: number;
      feedbackOverflow: string;
      inHeader: boolean;
      liveMessages: string[];
    }[] = [];
    const measure = async (state: string) => {
      const layout = await this.actions.evaluate((actions) => {
        const grid = document.querySelector(".admin-table-wrapper");
        const content = document.getElementById("admin-matrix");
        const feedback = document.getElementById("policy-save-status");
        const header = document.getElementById("admin-policy-header") ?? actions;
        if (!grid || !content || !feedback) throw new Error("Missing Admin layout");
        const style = getComputedStyle(feedback);
        return {
          headerHeight: header.getBoundingClientRect().height,
          actionsHeight: actions.getBoundingClientRect().height,
          gridTop: grid.getBoundingClientRect().top,
          pageScroll: document.scrollingElement!.scrollTop,
          contentScroll: content.scrollTop,
          feedback: feedback.textContent ?? "",
          feedbackState: feedback.dataset.state,
          feedbackHeight: feedback.getBoundingClientRect().height,
          feedbackOverflow: style.overflowY,
          inHeader: header.tagName === "HEADER" && header.contains(feedback),
          liveMessages: Array.from(
            header.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]'),
          )
            .filter((element) => element.getClientRects().length > 0)
            .map((element) => element.textContent ?? "")
            .filter(Boolean),
        };
      });
      snapshots.push({ state, ...layout });
    };
    const transitions: {
      label: string;
      samples: {
        headerHeight: number;
        gridTop: number;
        pageScroll: number;
        contentScroll: number;
        feedback: string;
        feedbackState: string | undefined;
      }[];
    }[] = [];
    const observe = async (label: string, action: () => Promise<void>) => {
      const monitor = await this.page.evaluateHandle(() => {
        const header =
          document.getElementById("admin-policy-header") ??
          document.getElementById("admin-actions");
        const grid = document.querySelector(".admin-table-wrapper");
        const content = document.getElementById("admin-matrix");
        const feedback = document.getElementById("policy-save-status");
        if (!header || !grid || !content || !feedback) {
          throw new Error("Missing Admin layout");
        }
        const samples: {
          headerHeight: number;
          gridTop: number;
          pageScroll: number;
          contentScroll: number;
          feedback: string;
          feedbackState: string | undefined;
        }[] = [];
        const sample = () => {
          samples.push({
            headerHeight: header.getBoundingClientRect().height,
            gridTop: grid.getBoundingClientRect().top,
            pageScroll: document.scrollingElement!.scrollTop,
            contentScroll: content.scrollTop,
            feedback: feedback.textContent ?? "",
            feedbackState: feedback.dataset.state,
          });
        };
        let frame: number;
        const tick = () => {
          sample();
          frame = requestAnimationFrame(tick);
        };
        tick();
        const observer = new MutationObserver(sample);
        observer.observe(header, { subtree: true, childList: true, attributes: true });
        return {
          stop: () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            sample();
            return samples;
          },
        };
      });
      try {
        await action();
        await this.page.evaluate(
          () => new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        );
      } finally {
        transitions.push({
          label,
          samples: await monitor.evaluate((value) => value.stop()),
        });
        await monitor.dispose();
      }
      await measure(label);
    };
    const save = async (label: string, response: SaveResponse = {}, failed = false) => {
      const held = await this.holdNextSave(response);
      await observe(label, async () => {
        try {
          await this.saveButton.click();
          await held.waitUntilRequested();
          await this.expectSaving(label.split(" ")[0]);
        } finally {
          held.release();
        }
        await held.waitUntilFinished();
        await expect(this.getPolicyControl("Maximum destinations", "registered")).toBeEnabled();
        if (failed) {
          await expect(this.saveStatus).toHaveAttribute("data-state", "error");
          await expect(this.saveButton).toBeEnabled();
        }
        else await expect(this.saveButton).toBeDisabled();
      });
    };

    await expect(this.content).toBeVisible();
    const initialScroll = await this.matrixViewport.evaluate((content) => {
      const scroller = window.innerWidth > 768
        ? content
        : document.scrollingElement!;
      scroller.scrollTop = 20;
      return scroller.scrollTop;
    });
    expect(initialScroll).toBeGreaterThan(0);
    await measure("empty");
    for (const plan of ["registered", "premium"] as const) {
      await this.getPolicyControl("Maximum destinations", plan).fill("2");
      await save(`${plan === "registered" ? "Registered" : "Premium"} success`);
    }
    const registered = this.getPolicyControl("Maximum destinations", "registered");
    await registered.fill("0");
    await observe("validation", async () => {
      await this.saveButton.click();
      await this.expectSaveFeedback(
        "Check the highlighted settings. No changes were saved.",
        "error",
      );
      await expect(registered).toBeFocused();
      await this.expectSaveRequestCount(2);
    });
    await observe("cleared validation", async () => {
      await registered.fill("3");
      await this.expectFeedbackCleared();
    });
    await save("Registered failure", { status: 500 }, true);
    await this.expectSaveFeedback(
      "Needs attention: Registered: Changes could not be saved. Please try again.",
      "error",
    );
    await this.getPolicyControl("Maximum destinations", "premium").fill("3");
    await this.mockSaveResponse(500);
    await save("Registered partial success", {}, true);
    await this.expectSaveFeedback(
      "Saved: Registered. Needs attention: Premium: Changes could not be saved. Please try again.",
      "error",
    );
    await observe("cleared partial success", async () => {
      await this.getPolicyControl("Maximum destinations", "premium").fill("4");
      await this.expectFeedbackCleared();
    });
    await this.mockSaveResponse();
    await save("Premium retry success");
    for (const plan of ["anonymous", "registered", "premium"] as const) {
      await this.getPolicyControl("Maximum destinations", plan).fill("5");
    }
    const message = "These settings could not be saved. Check the destination limit and try again.";
    await this.mockSaveResponse(400, { success: false, message });
    await save("Anonymous long failure", { status: 400, body: { success: false, message } }, true);
    await this.expectSaveFeedback(
      `Needs attention: Anonymous: ${message} Registered: ${message} Premium: ${message}`,
      "error",
    );
    if ((this.page.viewportSize()?.width ?? 0) === 320) {
      const overflow = await this.saveStatus.evaluate((feedback) => {
        const before = feedback.scrollTop;
        feedback.scrollTop = feedback.scrollHeight;
        return {
          overflows: feedback.scrollHeight > feedback.clientHeight,
          moved: feedback.scrollTop > before,
        };
      });
      expect(overflow).toEqual({ overflows: true, moved: true });
    }
    await observe("cleared long failure", async () => {
      await registered.fill("2");
      await this.expectFeedbackCleared();
    });
    await test.info().attach("admin-feedback-layout", {
      body: JSON.stringify({ snapshots, transitions }, null, 2),
      contentType: "application/json",
    });

    const baseline = snapshots[0];
    for (const snapshot of snapshots) {
      expect(snapshot.inHeader, snapshot.state).toBe(true);
      expect(snapshot.headerHeight, snapshot.state).toBe(baseline.headerHeight);
      expect(snapshot.actionsHeight, snapshot.state).toBe(baseline.actionsHeight);
      expect(snapshot.gridTop, snapshot.state).toBe(baseline.gridTop);
      expect(snapshot.feedbackHeight, snapshot.state).toBe(baseline.feedbackHeight);
      expect(snapshot.feedbackHeight).toBeGreaterThan(0);
      expect(snapshot.feedbackOverflow).toBe("auto");
      if (snapshot.state.endsWith("success") && !snapshot.state.includes("partial")) {
        expect(snapshot.liveMessages, snapshot.state).toEqual([]);
        expect(snapshot.feedbackState, snapshot.state).toBeUndefined();
      }
    }
    expect(snapshots.find((snapshot) => snapshot.state === "Registered partial success")?.feedback)
      .toBe("Saved: Registered. Needs attention: Premium: Changes could not be saved. Please try again.");
    for (const transition of transitions) {
      const before = transition.samples[0];
      for (const sample of transition.samples) {
        expect(sample.headerHeight, transition.label).toBe(before.headerHeight);
        expect(sample.gridTop, transition.label).toBe(before.gridTop);
        expect(sample.pageScroll, transition.label).toBe(before.pageScroll);
        expect(sample.contentScroll, transition.label).toBe(before.contentScroll);
        if (sample.feedbackState !== "error") {
          expect(sample.feedback, transition.label).not.toMatch(/Saved:|successfully/i);
          expect(sample.feedbackState, transition.label).not.toBe("success");
        }
      }
    }
  }

  async expectValidationFailure(setting: string, plan: PlanName): Promise<void> {
    await this.expectSaveFeedback(
      "Check the highlighted settings. No changes were saved.",
      "error",
    );
    await expect(this.getPolicyControl(setting, plan)).toBeFocused();
    await this.expectSaveRequestCount(0);
  }

  async expectSaving(plan: string): Promise<void> {
    await expect(this.saveStatus).toHaveAttribute("data-state", "saving");
    await expect(this.saveStatus).toContainText(`Saving ${plan}...`);
    await expect(this.saveStatus).not.toContainText("Saved:");
    await expect(this.saveButton).toHaveText("Save");
    await expect(this.saveButton).toBeDisabled();
    for (const control of await this.content.locator("input, select").all()) {
      await expect(control).toBeDisabled();
    }
  }

  async expectDuplicateActivationBlocked(): Promise<void> {
    const count = this.saveRequestCount;
    await this.page.locator("#policy-form").evaluate((form) => {
      if (!(form instanceof HTMLFormElement)) throw new Error("Missing form");
      form.requestSubmit();
      form.requestSubmit();
    });
    await this.expectSaveRequestCount(count);
  }

  async advancePendingSaveClock(): Promise<void> {
    await this.page.clock.fastForward(60 * 60 * 1000);
  }

  async installClock(): Promise<void> {
    await this.page.clock.install();
  }

  async changeTokenFromAnotherTab(token: string | null): Promise<void> {
    const tab = await this.page.context().newPage();
    const setupUrl = new URL("/__playwright__/auth-setup", Env.test).href;
    try {
      await tab.route(setupUrl, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
      );
      await tab.goto(setupUrl);
      await tab.evaluate((value) => {
        if (value === null) localStorage.removeItem("authToken");
        else localStorage.setItem("authToken", value);
      }, token);
    } finally {
      await tab.close();
    }
  }

  async expectSingleSaveLayout(): Promise<void> {
    await expect(this.actions).toBeVisible();
    await expect(this.saveButton).toHaveCount(1);
    await expect(
      this.table.locator("tfoot, button, .policy-save-status"),
    ).toHaveCount(0);
    await expect(
      this.page.locator("#policies-heading, .admin-description"),
    ).toHaveCount(0);
    const layout = await this.saveButton.evaluate((button) => {
      const content = document.getElementById("admin-content");
      const status = document.getElementById("policy-save-status");
      const row = document.getElementById("policy-form");
      if (!content || !status || !row) throw new Error("Missing Admin elements");
      const bounds = button.getBoundingClientRect();
      const rowBounds = row.getBoundingClientRect();
      const text = document.createRange();
      const label = button.querySelector(".admin-save-label");
      if (!label) throw new Error("Missing Save label");
      text.selectNodeContents(label);
      const style = getComputedStyle(button);
      const logout = document.getElementById("logout-btn");
      return {
        height: bounds.height,
        logoutHeight: logout?.getBoundingClientRect().height,
        expectedHeight: parseFloat(
          style.getPropertyValue("--auth-control-height"),
        ),
        naturalWidth:
          text.getBoundingClientRect().width +
          parseFloat(style.paddingLeft) +
          parseFloat(style.paddingRight) +
          parseFloat(style.borderLeftWidth) +
          parseFloat(style.borderRightWidth),
        width: bounds.width,
        center: bounds.left + bounds.width / 2,
        rowCenter: rowBounds.left + rowBounds.width / 2,
        verticalCenter: bounds.top + bounds.height / 2,
        rowVerticalCenter: rowBounds.top + rowBounds.height / 2,
        controlsInScroller: content.contains(button) || content.contains(status),
        brokenLabels: Array.from(
          document.querySelectorAll("[aria-labelledby]"),
        ).some((element) =>
          element
            .getAttribute("aria-labelledby")!
            .split(/\s+/)
            .some((id) => !document.getElementById(id)),
        ),
      };
    });
    expect(layout.height).toBe(layout.expectedHeight);
    if (layout.logoutHeight !== undefined) {
      expect(layout.height).toBe(layout.logoutHeight);
    }
    expect(Math.abs(layout.width - layout.naturalWidth)).toBeLessThan(1);
    expect(layout.center).toBeCloseTo(layout.rowCenter, 0);
    expect(layout.verticalCenter).toBeCloseTo(layout.rowVerticalCenter, 0);
    expect(layout.controlsInScroller).toBe(false);
    expect(layout.brokenLabels).toBe(false);
  }

  async expectNumericConstraints(
    maxDestinations = 5,
    maxNights = 30,
  ): Promise<void> {
    await expect(this.content).toBeVisible();
    for (const plan of ["anonymous", "registered", "premium"] as const) {
      for (const [setting, maximum] of [
        ["Maximum destinations", maxDestinations],
        ["Fixed nights (when locked)", maxNights],
      ] as const) {
        const control = this.getPolicyControl(setting, plan);
        await expect(control).toHaveAttribute("type", "number");
        await expect(control).toHaveAttribute("min", "1");
        await expect(control).toHaveAttribute("max", String(maximum));
        await expect(control).toHaveAttribute("step", "1");
        await expect(control).toHaveAttribute("required", "");
        await expect(control).toBeEnabled();
      }
    }
  }

  async saveNumericBoundaries(
    maxDestinations: number,
    fixedNights: number,
  ): Promise<void> {
    for (const [setting, value] of [
      ["Maximum destinations", maxDestinations],
      ["Fixed nights (when locked)", fixedNights],
    ] as const) {
      const control = this.getPolicyControl(setting, "registered");
      await control.fill(String(value));
      await expect
        .poll(() =>
          control.evaluate((input) => {
            if (!(input instanceof HTMLInputElement)) {
              throw new Error("Policy control must be a native input");
            }
            return input.validity.valid;
          }),
        )
        .toBe(true);
    }

    const previousCount = this.saveRequestCount;
    await this.saveButton.click();
    await this.expectSaveRequestCount(previousCount + 1);
    await this.expectSaveComplete();
  }

  async expectInvalidNumbersBlocked(): Promise<void> {
    const previousCount = this.saveRequestCount;
    for (const [setting, maximum] of [
      ["Maximum destinations", 5],
      ["Fixed nights (when locked)", 30],
    ] as const) {
      const control = this.getPolicyControl(setting, "registered");
      for (const [value, flag] of [
        ["", "valueMissing"],
        ["0", "rangeUnderflow"],
        [String(maximum + 1), "rangeOverflow"],
        ["999", "rangeOverflow"],
        ["1.5", "stepMismatch"],
      ]) {
        await control.fill(value);
        const validity = await control.evaluate((input) => {
          if (!(input instanceof HTMLInputElement)) {
            throw new Error("Policy control must be a native input");
          }
          return {
            valid: input.validity.valid,
            valueMissing: input.validity.valueMissing,
            rangeUnderflow: input.validity.rangeUnderflow,
            rangeOverflow: input.validity.rangeOverflow,
            stepMismatch: input.validity.stepMismatch,
          };
        });
        expect(validity).toMatchObject({ valid: false, [flag]: true });
        await this.saveButton.click();
        await expect(control).toBeFocused();
        await expect(control).toHaveValue(value);
        expect(this.saveRequestCount).toBe(previousCount);
      }
      await control.fill("1");
    }
  }

  async expectNumericKeyboardChanges(): Promise<void> {
    for (const [setting, maximum] of [
      ["Maximum destinations", 5],
      ["Fixed nights (when locked)", 30],
    ] as const) {
      const control = this.getPolicyControl(setting, "registered");
      await control.fill("2");
      await control.press("ArrowUp");
      await expect(control).toHaveValue("3");
      await control.press("ArrowDown");
      await expect(control).toHaveValue("2");
      await control.fill("1");
      await control.press("ArrowDown");
      await expect(control).toHaveValue("1");
      await control.fill(String(maximum));
      await control.press("ArrowUp");
      await expect(control).toHaveValue(String(maximum));
    }
  }

  private wheelScroller(axis: "X" | "Y"): Locator {
    if (axis === "X") return this.table.locator("..");
    return (this.page.viewportSize()?.width ?? 0) > 768
      ? this.matrixViewport
      : this.page.locator("html");
  }

  private async observeWheel(control: Locator): Promise<void> {
    await control.evaluate((input) => {
      delete input.dataset.wheelTrusted;
      delete input.dataset.wheelPrevented;
      input.addEventListener(
        "wheel",
        (event) => {
          input.dataset.wheelTrusted = String(event.isTrusted);
          input.dataset.wheelPrevented = String(event.defaultPrevented);
          input.dataset.wheelCtrl = String(event.ctrlKey);
        },
        { once: true },
      );
    });
  }

  async expectWheelScrolling(
    focused: boolean,
    width: number,
    axis: "X" | "Y" = "Y",
    setting = "Maximum destinations",
  ): Promise<void> {
    await expect
      .poll(() =>
        this.matrixViewport.evaluate((content) => getComputedStyle(content).overflowY),
      )
      .toBe("auto");

    const control = this.getPolicyControl(setting, "registered");
    await control.fill("2");
    if (focused) {
      await control.focus();
    } else {
      await control.blur();
    }
    await control.hover();

    const scroller = this.wheelScroller(axis);
    const measure = () =>
      scroller.evaluate(
        (element, direction) => ({
          position: direction === "X" ? element.scrollLeft : element.scrollTop,
          maximum:
            direction === "X"
              ? element.scrollWidth - element.clientWidth
              : element.scrollHeight - element.clientHeight,
        }),
        axis,
      );
    await expect.poll(async () => (await measure()).maximum).toBeGreaterThan(0);
    const before = await measure();
    const delta = before.position < before.maximum / 2 ? 100 : -100;

    await this.observeWheel(control);
    await this.page.mouse.wheel(axis === "X" ? delta : 0, axis === "Y" ? delta : 0);
    await expect(control).toHaveAttribute("data-wheel-trusted", "true");
    await expect(control).toHaveAttribute("data-wheel-prevented", String(focused));
    await expect
      .poll(async () => (await measure()).position)
      .not.toBe(before.position);
    await expect(control).toHaveValue("2");
    if (focused) {
      await expect(control).toBeFocused();
    } else {
      await expect(control).not.toBeFocused();
    }
  }

  async expectWheelUnitsAndZoom(): Promise<void> {
    const control = this.getPolicyControl("Maximum destinations", "registered");
    await control.fill("2");
    await control.focus();
    const scroller = this.wheelScroller("Y");
    const positions: number[] = [];

    for (const deltaMode of [1, 2]) {
      await scroller.evaluate((element) => {
        element.scrollTop = 0;
      });
      await control.dispatchEvent("wheel", {
        deltaY: 1,
        deltaMode,
        bubbles: true,
        cancelable: true,
      });
      const position = await scroller.evaluate((element) => element.scrollTop);
      expect(position).toBeGreaterThan(0);
      positions.push(position);
      await expect(control).toHaveValue("2");
    }
    expect(positions[1]).toBeGreaterThan(positions[0]);

    await control.hover();
    await this.observeWheel(control);
    const viewportWidth = await this.page.evaluate(() => window.innerWidth);
    const browserZooms =
      this.page.context().browser()?.browserType().name() === "firefox";
    await this.page.keyboard.down("Control");
    try {
      await this.page.mouse.wheel(0, -100);
      await expect(control).toHaveAttribute("data-wheel-trusted", "true");
      await expect(control).toHaveAttribute("data-wheel-ctrl", "true");
      await expect(control).toHaveAttribute("data-wheel-prevented", "false");
      await expect(control).toHaveValue("2");
      await expect(control).toBeFocused();
      if (browserZooms) {
        await expect
          .poll(() => this.page.evaluate(() => window.innerWidth))
          .toBeLessThan(viewportWidth);
      }
    } finally {
      try {
        if (browserZooms) {
          // Firefox retains native wheel zoom across browser contexts.
          await this.page.mouse.move(0, 0);
          await this.page.mouse.wheel(0, 100);
          await expect
            .poll(() => this.page.evaluate(() => window.innerWidth))
            .toBe(viewportWidth);
        }
      } finally {
        await this.page.keyboard.up("Control");
      }
    }
    await control.press("ArrowUp");
    await expect(control).toHaveValue("3");
    await control.press("ArrowDown");
    await expect(control).toHaveValue("2");
  }

  async expectConstraintsUnavailable(): Promise<void> {
    await expect(this.content).toBeHidden();
    await expect(this.content.locator('input[type="number"]')).toHaveCount(0);
    await expect(this.page.locator("#save-policies")).toHaveCount(1);
    await expect(this.page.locator("#save-policies")).toBeDisabled();
    expect(this.saveRequestCount).toBe(0);
  }
}
