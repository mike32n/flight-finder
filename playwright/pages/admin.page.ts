import { Locator, Page, expect } from "@playwright/test";
import Env from "../utils/env";

type PlanName = "anonymous" | "registered" | "premium";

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
  readonly table: Locator;
  readonly columnHeaders: Locator;
  readonly policyRows: Locator;
  readonly saveButtons: Locator;
  readonly saveStatuses: Locator;

  private requestCount = 0;
  private saveRequestCount = 0;
  private authorizationHeader: string | undefined;
  private lastSaveRequest:
    | {
        plan: string | undefined;
        policy: unknown;
        authorization: string | undefined;
      }
    | undefined;

  constructor(page: Page) {
    this.page = page;

    this.heading = page.getByRole("heading", { level: 1 });

    this.status = page.locator("#admin-status");
    this.content = page.locator("#admin-content");
    this.table = page.locator("#plan-policies-table");
    this.columnHeaders = this.table.locator("thead th");
    this.policyRows = this.table.locator("tbody tr");
    this.saveButtons = this.table.locator('tfoot button[type="submit"]');
    this.saveStatuses = this.table.locator(".policy-save-status");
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
    await this.page.route("**/api/admin/plan-policies/*", async (route) => {
      const plan = new URL(route.request().url()).pathname.split("/").pop();

      const policy = route.request().postDataJSON();

      this.saveRequestCount++;
      this.lastSaveRequest = {
        plan,
        policy,
        authorization: route.request().headers().authorization,
      };

      await route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(
          body === undefined ? { success: true, plan, policy } : body,
        ),
      });
    });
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

  getSaveButton(plan: PlanName): Locator {
    return this.saveButtons.nth(planColumns[plan]);
  }

  getSaveStatus(plan: PlanName): Locator {
    return this.saveStatuses.nth(planColumns[plan]);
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
    expect(this.lastSaveRequest).toEqual({
      plan,
      policy,
      authorization: `Bearer ${token}`,
    });
  }

  async expectSaveRequestCount(count: number): Promise<void> {
    await expect.poll(() => this.saveRequestCount).toBe(count);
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
    await this.getSaveButton("registered").click();
    await this.expectSaveRequestCount(previousCount + 1);
    await expect(this.getSaveStatus("registered")).toHaveText("Saved.");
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
        await this.getSaveButton("registered").click();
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
    return this.page.url().includes("#admin") &&
      (this.page.viewportSize()?.width ?? 0) > 768
      ? this.content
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
        this.content.evaluate((content) => getComputedStyle(content).overflowY),
      )
      .toBe(
        this.page.url().includes("#admin") && width > 768 ? "auto" : "visible",
      );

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
    await expect(this.saveButtons).toHaveCount(3);
    for (const button of await this.saveButtons.all()) {
      await expect(button).toBeDisabled();
    }
    expect(this.saveRequestCount).toBe(0);
  }
}
