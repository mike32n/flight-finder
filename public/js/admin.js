(() => {
  const plans = ["anonymous", "registered", "premium"];

  const planLabels = {
    anonymous: "Anonymous",
    registered: "Registered",
    premium: "Premium",
  };

  let canEdit = false;
  let isSaving = false;
  let accessVersion = 0;
  let pageActive = true;
  let policiesLoaded = false;
  let policyLoadPromise = null;
  let baselinePolicies = null;
  let policyToken = null;
  let policySession = null;
  let activeSave = null;
  const embedded = document.getElementById("admin-view") !== null;
  let adminScrollRegion = null;

  function initializeAdminScrolling() {
    if (adminScrollRegion) return;

    const shell = document.getElementById("app-shell") ??
      document.querySelector("main.admin-container");
    const view = document.getElementById("admin-view") ?? shell;
    const header = document.getElementById("admin-policy-header");
    const content = document.getElementById("admin-content");
    const viewport = document.getElementById("admin-matrix");
    const table = document.getElementById("plan-policies-table");
    const rail = document.getElementById("admin-scrollbar");
    const thumb = document.getElementById("admin-scrollbar-thumb");

    if (!shell || !view || !header || !content || !viewport || !table || !rail || !thumb) {
      throw new Error("Administration scrolling elements are missing");
    }

    const update = () => {
      const desktop = window.matchMedia("(min-width: 769px)").matches;
      const visible = pageActive && !view.hidden;
      const hasContent = !content.hidden && table.tBodies[0].rows.length > 0;

      if (desktop && visible) {
        const shellRect = shell.getBoundingClientRect();
        const shellStyle = getComputedStyle(shell);
        const viewportStyle = getComputedStyle(viewport);
        const headerStyle = getComputedStyle(header);
        const fixedHeight = hasContent
          ? viewport.getBoundingClientRect().top - shellRect.top
          : header.getBoundingClientRect().bottom - shellRect.top +
            Number.parseFloat(headerStyle.marginBottom);
        const bottomSpace = Number.parseFloat(shellStyle.paddingBottom) +
          Number.parseFloat(shellStyle.borderBottomWidth);
        const tableHeight = hasContent
          ? table.getBoundingClientRect().height +
            Number.parseFloat(viewportStyle.paddingTop) +
            Number.parseFloat(viewportStyle.paddingBottom) +
            Number.parseFloat(viewportStyle.borderTopWidth) +
            Number.parseFloat(viewportStyle.borderBottomWidth)
          : 0;
        const minimumMatrixHeight = hasContent ? 120 : 0;
        const availableHeight = window.innerHeight -
          Number.parseFloat(shellStyle.marginTop) -
          Number.parseFloat(shellStyle.marginBottom);
        const matrixHeight = hasContent
          ? Math.max(
              minimumMatrixHeight,
              Math.min(tableHeight, availableHeight - fixedHeight - bottomSpace),
            )
          : 0;

        const dimensions = {
          "--admin-matrix-height": matrixHeight,
          "--admin-shell-height": fixedHeight + matrixHeight + bottomSpace,
          "--admin-shell-min-height": fixedHeight + minimumMatrixHeight + bottomSpace,
        };
        for (const [property, height] of Object.entries(dimensions)) {
          const value = `${height}px`;
          if (shell.style.getPropertyValue(property) !== value) {
            shell.style.setProperty(property, value);
          }
        }
      } else {
        for (const property of [
          "--admin-matrix-height",
          "--admin-shell-height",
          "--admin-shell-min-height",
        ]) {
          shell.style.removeProperty(property);
        }
      }

      rail.dataset.hasContent = String(desktop && visible && hasContent);
      adminScrollRegion.update({
        enabled: desktop && visible,
        hasContent,
        railHeight: viewport.clientHeight,
      });
    };

    adminScrollRegion = createScrollRegion({ viewport, rail, thumb, onScroll: update });
    const resizeObserver = new ResizeObserver(update);
    for (const element of [header, content, viewport, table, rail]) {
      resizeObserver.observe(element);
    }
    const appHeader = document.getElementById("app-header");
    if (appHeader) resizeObserver.observe(appHeader);

    const mutationObserver = new MutationObserver(update);
    for (const element of [header, content]) {
      mutationObserver.observe(element, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden"],
      });
    }
    if (embedded) {
      mutationObserver.observe(view, { attributes: true, attributeFilter: ["hidden"] });
    }

    window.addEventListener("resize", update);
    window.addEventListener("pageshow", update);
    window.addEventListener("pagehide", (event) => {
      adminScrollRegion.cancelDrag();
      if (!event.persisted) {
        resizeObserver.disconnect();
        mutationObserver.disconnect();
        window.removeEventListener("resize", update);
        window.removeEventListener("pageshow", update);
        adminScrollRegion.destroy();
      }
    });
    update();
  }

  const weekdays = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];

  const fields = [
    {
      key: "canSelectOrigin",
      label: "Choose departure airport",
      type: "boolean",
    },
    {
      key: "maxDestinations",
      label: "Maximum destinations",
      type: "number",
    },
    {
      key: "canSelectWeekday",
      label: "Choose departure weekday",
      type: "boolean",
    },
    {
      key: "fixedWeekday",
      label: "Fixed weekday (when locked)",
      type: "weekday",
    },
    {
      key: "canSelectNights",
      label: "Choose number of nights",
      type: "boolean",
    },
    {
      key: "fixedNights",
      label: "Fixed nights (when locked)",
      type: "number",
    },
    {
      key: "canSelectStartDate",
      label: "Choose search start date",
      type: "boolean",
    },
    {
      key: "smartFlexEnabled",
      label: "Smart Flex",
      type: "boolean",
    },
    {
      key: "searchHistoryEnabled",
      label: "Search history",
      type: "boolean",
    },
    {
      key: "favouritesEnabled",
      label: "Favourites",
      type: "boolean",
    },
    {
      key: "adsEnabled",
      label: "Advertisements",
      type: "boolean",
    },
  ];

  function hasValidPolicy(policy) {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
      return false;
    }

    return fields.every((field) => {
      const value = policy[field.key];

      if (field.type === "boolean") {
        return typeof value === "boolean";
      }

      if (field.type === "weekday") {
        return Number.isInteger(value) && value >= 0 && value <= 6;
      }

      return Number.isInteger(value) && value > 0;
    });
  }

  function hasValidPolicies(policies) {
    return (
      policies &&
      typeof policies === "object" &&
      plans.every((plan) => hasValidPolicy(policies[plan]))
    );
  }

  function protectNumericInputFromWheel(event) {
    const control = event.currentTarget;

    if (document.activeElement !== control || event.defaultPrevented) {
      return;
    }

    if (event.ctrlKey || event.metaKey || !event.cancelable) {
      // Chromium can step a number during a zoom gesture; cancel only that edit.
      const preventStep = (inputEvent) => inputEvent.preventDefault();
      const cleanup = () => {
        control.removeEventListener("beforeinput", preventStep);
        control.removeEventListener("keydown", cleanup);
      };
      control.addEventListener("beforeinput", preventStep, { once: true });
      control.addEventListener("keydown", cleanup, { once: true });
      setTimeout(cleanup, 0);
      return;
    }

    event.preventDefault();

    const style = getComputedStyle(control);
    const lineHeight =
      Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize);
    const deltas =
      event.shiftKey && event.deltaX === 0
        ? { X: event.deltaY, Y: 0 }
        : { X: event.deltaX, Y: event.deltaY };

    for (const axis of ["X", "Y"]) {
      let delta = deltas[axis];

      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= lineHeight;

      let pageUnits = event.deltaMode === WheelEvent.DOM_DELTA_PAGE;
      const position = axis === "X" ? "scrollLeft" : "scrollTop";
      const extent = axis === "X" ? "scrollWidth" : "scrollHeight";
      const size = axis === "X" ? "clientWidth" : "clientHeight";

      for (
        let node = control.parentElement;
        node && delta;
        node = node.parentElement
      ) {
        const nodeStyle = getComputedStyle(node);
        const overflow = nodeStyle[`overflow${axis}`];
        const isRoot = node === document.scrollingElement;

        if (
          !isRoot &&
          (!["auto", "scroll"].includes(overflow) || node[extent] <= node[size])
        ) {
          continue;
        }

        if (pageUnits) {
          delta *= node[size];
          pageUnits = false;
        }

        const before = node[position];
        node[position] += delta;
        delta -= node[position] - before;

        if (["contain", "none"].includes(nodeStyle[`overscrollBehavior${axis}`])) {
          break;
        }
      }
    }
  }

  function createPolicyControl(field, plan, value, numericLimits) {
    const control = document.createElement(
      field.type === "weekday" ? "select" : "input",
    );

    control.id = `${plan}-${field.key}`;
    control.name = field.key;
    control.setAttribute("form", "policy-form");
    control.setAttribute("aria-label", `${planLabels[plan]}: ${field.label}`);

    if (field.type === "boolean") {
      control.type = "checkbox";
      control.checked = value;
    } else if (field.type === "weekday") {
      weekdays.forEach((label, index) => {
        const option = document.createElement("option");

        option.value = String(index);
        option.textContent = label;
        control.appendChild(option);
      });

      control.value = String(value);
      control.required = true;
    } else {
      control.type = "number";
      control.min = "1";
      control.max = String(numericLimits[field.key]);
      control.step = "1";
      control.required = true;
      control.value = String(value);
      control.addEventListener("wheel", protectNumericInputFromWheel, {
        passive: false,
      });
    }

    return control;
  }

  function renderPolicies(policies, numericLimits) {
    const fragment = document.createDocumentFragment();

    for (const field of fields) {
      const row = document.createElement("tr");
      const heading = document.createElement("th");

      heading.scope = "row";
      heading.textContent = field.label;
      row.appendChild(heading);

      for (const plan of plans) {
        const cell = document.createElement("td");

        cell.appendChild(
          createPolicyControl(
            field,
            plan,
            policies[plan][field.key],
            numericLimits,
          ),
        );
        row.appendChild(cell);
      }

      fragment.appendChild(row);
    }

    document.getElementById("plan-policies-body").replaceChildren(fragment);
  }

  function resetAdminView() {
    activeSave?.controller.abort();
    activeSave = null;
    canEdit = false;
    isSaving = false;
    policiesLoaded = false;
    baselinePolicies = null;
    policyToken = null;
    policySession = null;

    document.getElementById("admin-actions").hidden = true;
    document.getElementById("admin-content").hidden = true;
    setControlsDisabled(true);
    document.getElementById("plan-policies-body").replaceChildren();

    clearSaveStatus();
    setSaveButtonLabel("Save");
  }

  function redirectToSearch({ expired = false } = {}) {
    resetAdminView();
    localStorage.removeItem("authToken");

    if (expired) {
      sessionStorage.setItem("flightFinder.sessionExpired", "true");
    }

    window.location.replace("/");
  }

  function isCurrentAccess(version, token) {
    return (
      pageActive &&
      version === accessVersion &&
      token === localStorage.getItem("authToken")
    );
  }

  function showError(message) {
    resetAdminView();
    policiesLoaded = false;

    const status = document.getElementById("admin-status");

    status.textContent = message;
    status.dataset.state = "error";
    status.hidden = false;
  }

  function setControlsDisabled(disabled) {
    document
      .querySelectorAll(
        "#admin-content input, #admin-content select, #admin-content button",
      )
      .forEach((control) => {
        control.disabled = disabled;
      });
    updateSaveButton(disabled);
  }

  function showSaveStatus(message, state) {
    const status = document.getElementById("policy-save-status");

    status.textContent = message;
    status.dataset.state = state;
  }

  function clearSaveStatus() {
    const status = document.getElementById("policy-save-status");
    status.textContent = "";
    delete status.dataset.state;
  }

  function setSaveButtonLabel(label) {
    document.querySelector("#save-policies .admin-save-label").textContent = label;
  }

  function getModifiedPlans() {
    if (!baselinePolicies) return [];

    return plans.filter((plan) => {
      const policy = readPolicy(plan);
      return fields.some(
        (field) => policy[field.key] !== baselinePolicies[plan][field.key],
      );
    });
  }

  function updateSaveButton(disabled = false) {
    document.getElementById("save-policies").disabled =
      disabled || !canEdit || isSaving || getModifiedPlans().length === 0;
  }

  function hasCurrentPolicyAccess() {
    return (
      canEdit &&
      policyToken === localStorage.getItem("authToken") &&
      (!embedded ||
        (isSessionContextCurrent(policySession) && authUser?.isAdmin === true))
    );
  }

  function isCurrentSave(attempt) {
    return (
      activeSave === attempt &&
      isCurrentAccess(attempt.version, attempt.token) &&
      hasCurrentPolicyAccess()
    );
  }

  function readPolicy(plan) {
    return Object.fromEntries(
      fields.map((field) => {
        const control = document.getElementById(`${plan}-${field.key}`);

        const value =
          field.type === "boolean" ? control.checked : Number(control.value);

        return [field.key, value];
      }),
    );
  }

  function applyPolicy(plan, policy) {
    for (const field of fields) {
      const control = document.getElementById(`${plan}-${field.key}`);

      if (field.type === "boolean") {
        control.checked = policy[field.key];
      } else {
        control.value = String(policy[field.key]);
      }
    }
  }

  async function loadPolicies({ redirectOnUnauthorized = true } = {}) {
    const version = ++accessVersion;

    resetAdminView();

    const status = document.getElementById("admin-status");

    status.textContent = "Loading plan policies...";
    status.dataset.state = "loading";
    status.hidden = false;

    let token;
    let errorMessage =
      "Plan policies could not be loaded. Please reload to try again.";

    try {
      token = localStorage.getItem("authToken");

      if (!token) {
        if (redirectOnUnauthorized) redirectToSearch();
        return false;
      }

      const response = await fetch("/api/admin/plan-policies", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        cache: "no-store",
      });

      if (!isCurrentAccess(version, token)) return;

      if (response.status === 401) {
        if (redirectOnUnauthorized) {
          redirectToSearch({ expired: true });
        } else {
          endSession({ expired: true });
        }
        return false;
      }

      if (response.status === 403) {
        showError("Admin access required.");
        return false;
      }

      if (!response.ok) {
        throw new Error("Plan policy request failed.");
      }

      const data = await response.json();

      if (!isCurrentAccess(version, token)) return;

      if (data?.success !== true || !hasValidPolicies(data.policies)) {
        throw new Error("Invalid plan policy response.");
      }

      errorMessage =
        "Numeric input limits could not be loaded. Please reload to try again.";

      const configResponse = await fetch("/config", { cache: "no-store" });

      if (!isCurrentAccess(version, token)) return;
      if (!configResponse.ok) throw new Error("Configuration request failed.");

      const config = await configResponse.json();

      if (!isCurrentAccess(version, token)) return;

      const numericLimits = {
        maxDestinations: config?.destinations?.maxSelected,
        fixedNights: config?.search?.maxNights,
      };

      if (
        !Object.values(numericLimits).every(
          (value) => Number.isSafeInteger(value) && value >= 1,
        )
      ) {
        throw new Error("Invalid numeric input limits.");
      }

      renderPolicies(data.policies, numericLimits);
      baselinePolicies = Object.fromEntries(
        plans.map((plan) => [plan, { ...data.policies[plan] }]),
      );
      policyToken = token;
      policySession = embedded ? getSessionContext() : null;

      canEdit = true;
      setControlsDisabled(false);

      status.hidden = true;
      document.getElementById("admin-actions").hidden = false;
      document.getElementById("admin-content").hidden = false;
      policiesLoaded = true;
      return true;
    } catch {
      if (!isCurrentAccess(version, token)) return;

      showError(errorMessage);
      return true;
    }
  }

  async function initializeAdminView() {
    if (policiesLoaded && hasCurrentPolicyAccess()) return true;
    if (policyLoadPromise) return policyLoadPromise;

    const loadPromise = loadPolicies({ redirectOnUnauthorized: false });
    policyLoadPromise = loadPromise;

    try {
      return await loadPromise;
    } finally {
      if (policyLoadPromise === loadPromise) {
        policyLoadPromise = null;
      }
    }
  }

  async function savePolicies() {
    if (!canEdit || isSaving) return;

    if (!hasCurrentPolicyAccess()) {
      showError("Your access has changed. Please reload to try again.");
      return;
    }

    const modifiedPlans = getModifiedPlans();
    if (modifiedPlans.length === 0) return;

    for (const plan of modifiedPlans) {
      for (const field of fields) {
        if (!document.getElementById(`${plan}-${field.key}`).reportValidity()) {
          showSaveStatus(
            "Check the highlighted settings. No changes were saved.",
            "error",
          );
          return;
        }
      }
    }

    const policies = Object.fromEntries(
      modifiedPlans.map((plan) => [plan, readPolicy(plan)]),
    );
    const attempt = {
      version: accessVersion,
      token: policyToken,
      controller: new AbortController(),
    };
    const saved = [];
    const failed = [];

    activeSave = attempt;
    isSaving = true;
    setControlsDisabled(true);

    try {
      for (const [index, plan] of modifiedPlans.entries()) {
        if (!isCurrentSave(attempt)) return;

        showSaveStatus(
          `Saving ${planLabels[plan]}...`,
          "saving",
        );

        try {
          const response = await fetch(`/api/admin/plan-policies/${plan}`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${attempt.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(policies[plan]),
            cache: "no-store",
            signal: attempt.controller.signal,
          });

          if (!isCurrentSave(attempt)) return;

          if (response.status === 401) {
            redirectToSearch({ expired: true });
            return;
          }

          if (response.status === 403) {
            showError("Admin access required.");
            return;
          }

          const data = await response.json().catch(() => null);

          if (!isCurrentSave(attempt)) return;

          if (!response.ok) {
            const message =
              response.status >= 400 &&
              response.status < 500 &&
              typeof data?.message === "string"
                ? data.message
                : "Changes could not be saved. Please try again.";

            failed.push(`${planLabels[plan]}: ${message}`);
            continue;
          }

          if (
            data?.success !== true ||
            data.plan !== plan ||
            !hasValidPolicy(data.policy)
          ) {
            throw new Error("Invalid save response.");
          }

          applyPolicy(plan, data.policy);
          baselinePolicies[plan] = { ...data.policy };
          saved.push(planLabels[plan]);
        } catch {
          if (!isCurrentSave(attempt)) return;

          failed.push(
            `${planLabels[plan]}: Save could not be confirmed. Reload to check or retry.`,
            ...modifiedPlans
              .slice(index + 1)
              .map((pending) => `${planLabels[pending]}: Not attempted.`),
          );
          // Navigation can reject fetch before pagehide invalidates this attempt.
          break;
        }
      }

      if (failed.length) {
        showSaveStatus(
          `${saved.length ? `Saved: ${saved.join(", ")}. ` : ""}Needs attention: ${failed.join(" ")}`,
          "error",
        );
      } else {
        clearSaveStatus();
        setSaveButtonLabel("Saved");
      }
    } finally {
      if (activeSave === attempt) {
        const current = isCurrentSave(attempt);
        activeSave = null;
        isSaving = false;
        if (current) {
          setControlsDisabled(!canEdit);
        } else {
          showError("Your access has changed. Please reload to try again.");
        }
      }
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    initializeAdminScrolling();
    document.getElementById("policy-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void savePolicies();
    });

    const onEdit = () => {
      if (!canEdit || isSaving) return;
      setSaveButtonLabel("Save");
      clearSaveStatus();
      updateSaveButton();
    };
    document.getElementById("plan-policies-body").addEventListener("input", onEdit);
    document
      .getElementById("plan-policies-body")
      .addEventListener("change", onEdit);
  });

  if (embedded) {
    window.initializeAdminView = initializeAdminView;
    window.invalidateAdminView = () => {
      accessVersion++;
      policyLoadPromise = null;
      resetAdminView();
    };
    window.addEventListener("auth-changed", window.invalidateAdminView);
  }

  window.addEventListener("pageshow", () => {
    pageActive = true;
    if (!embedded) void loadPolicies();
  });

  window.addEventListener("pagehide", () => {
    pageActive = false;
    accessVersion++;
    policiesLoaded = false;
    policyLoadPromise = null;

    resetAdminView();
  });

  window.addEventListener("storage", (event) => {
    if ((event.key === "authToken" || event.key === null) && pageActive) {
      if (embedded) {
        accessVersion++;
        policiesLoaded = false;
        policyLoadPromise = null;
        resetAdminView();
      } else {
        void loadPolicies();
      }
    }
  });
})();
