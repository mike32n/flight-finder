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
  const embedded = document.getElementById("admin-view") !== null;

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
    control.setAttribute("form", `policy-form-${plan}`);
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
    canEdit = false;
    isSaving = false;

    document.getElementById("admin-content").hidden = true;
    setControlsDisabled(true);
    document.getElementById("plan-policies-body").replaceChildren();

    document.querySelectorAll(".policy-save-status").forEach((status) => {
      status.textContent = "";
      delete status.dataset.state;
    });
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
  }

  function showSaveStatus(plan, message, state) {
    const status = document.getElementById(`${plan}-save-status`);

    status.textContent = message;
    status.dataset.state = state;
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

      canEdit = true;
      setControlsDisabled(false);

      status.hidden = true;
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
    if (policiesLoaded) return true;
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

  async function savePolicy(plan) {
    if (!canEdit || isSaving) return;

    const version = accessVersion;
    let token;

    const form = document.getElementById(`policy-form-${plan}`);

    if (!form.reportValidity()) return;

    const policy = readPolicy(plan);

    isSaving = true;
    setControlsDisabled(true);
    showSaveStatus(plan, "Saving...", "saving");

    try {
      token = localStorage.getItem("authToken");

      if (!token) {
        redirectToSearch();
        return;
      }

      const response = await fetch(`/api/admin/plan-policies/${plan}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(policy),
        cache: "no-store",
      });

      if (!isCurrentAccess(version, token)) return;

      if (response.status === 401) {
        redirectToSearch({ expired: true });
        return;
      }

      if (response.status === 403) {
        showError("Admin access required.");
        return;
      }

      const data = await response.json().catch(() => null);

      if (!isCurrentAccess(version, token)) return;

      if (!response.ok) {
        const message =
          response.status >= 400 &&
          response.status < 500 &&
          typeof data?.message === "string"
            ? data.message
            : "Changes could not be saved. Please try again.";

        showSaveStatus(plan, message, "error");
        return;
      }

      if (
        data?.success !== true ||
        data.plan !== plan ||
        !hasValidPolicy(data.policy)
      ) {
        throw new Error("Invalid save response.");
      }

      applyPolicy(plan, data.policy);
      showSaveStatus(plan, "Saved.", "success");
    } catch {
      if (!isCurrentAccess(version, token)) return;

      showSaveStatus(
        plan,
        "Changes could not be saved. Please try again.",
        "error",
      );
    } finally {
      if (version === accessVersion && pageActive) {
        isSaving = false;
        setControlsDisabled(!canEdit);
      }
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    for (const plan of plans) {
      document
        .getElementById(`policy-form-${plan}`)
        .addEventListener("submit", (event) => {
          event.preventDefault();
          void savePolicy(plan);
        });
    }
  });

  if (embedded) {
    window.initializeAdminView = initializeAdminView;
  }

  window.addEventListener("pageshow", () => {
    pageActive = true;
    if (!embedded) void loadPolicies();
  });

  window.addEventListener("pagehide", () => {
    pageActive = false;
    accessVersion++;
    policiesLoaded = false;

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
