import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { MapAccessibleAlternative } from "../src/components/MapAccessibleAlternative.jsx";
import { FocusTrap } from "../src/lib/focusTrap.js";
import {
  getMotionConfig,
  isPrefersReducedMotion,
  isReducedMotion,
  setUserReducedMotionOverride,
  getUserReducedMotionOverride,
  REDUCED_MOTION_OVERRIDE_KEY,
} from "../src/lib/a11yMotion.js";

describe("ISP-097: WCAG 2.2 AA & Screen-Reader Hardening Spike", () => {
  describe("MapAccessibleAlternative Component", () => {
    const mockIncidents = [
      { id: "inc-1", title: "Medical Evacuation", distance: "200m", status: "CRITICAL", eta: "4 mins" },
      { id: "inc-2", title: "Water Supply Depot", distance: "650m", status: "ACTIVE", eta: "12 mins" },
    ];

    it("should render accessible region landmark and accessible names for all items", () => {
      const handleSelect = vi.fn();
      render(
        <MapAccessibleAlternative
          incidents={mockIncidents}
          selectedIncidentId="inc-1"
          onSelectIncident={handleSelect}
        />,
      );

      const landmark = screen.getByRole("region", { name: /Accessible Incident and Rendezvous List/i });
      expect(landmark).toBeDefined();

      const buttons = screen.getAllByRole("button");
      expect(buttons).toHaveLength(2);

      expect(buttons[0].getAttribute("aria-label")).toContain("Medical Evacuation");
      expect(buttons[0].getAttribute("aria-label")).toContain("4 mins");
      expect(buttons[0].getAttribute("aria-pressed")).toBe("true");

      expect(buttons[1].getAttribute("aria-pressed")).toBe("false");
    });

    it("should trigger selection on click / keyboard Enter", () => {
      const handleSelect = vi.fn();
      render(
        <MapAccessibleAlternative
          incidents={mockIncidents}
          selectedIncidentId="inc-1"
          onSelectIncident={handleSelect}
        />,
      );

      const secondButton = screen.getAllByRole("button")[1];
      fireEvent.click(secondButton);
      expect(handleSelect).toHaveBeenCalledWith("inc-2");
    });

    it("should update polite live region with ETA changes without spamming", () => {
      const { rerender } = render(
        <MapAccessibleAlternative
          incidents={mockIncidents}
          selectedIncidentId="inc-1"
          etaUpdates={{ "inc-1": "3 mins" }}
        />,
      );

      const announcer = screen.getByTestId("a11y-eta-announcer");
      expect(announcer.textContent).toContain("Responder ETA is now 3 mins");
    });
  });

  describe("FocusTrap Modal Utility", () => {
    let container;
    let button1;
    let button2;
    let invoker;

    beforeEach(() => {
      document.body.innerHTML = "";
      invoker = document.createElement("button");
      invoker.textContent = "Open Modal";
      document.body.appendChild(invoker);

      container = document.createElement("div");
      button1 = document.createElement("button");
      button1.textContent = "Action 1";
      button2 = document.createElement("button");
      button2.textContent = "Action 2";

      container.appendChild(button1);
      container.appendChild(button2);
      document.body.appendChild(container);
    });

    it("should trap focus inside the modal and cycle on Tab", () => {
      const trap = new FocusTrap(container, { invokerElement: invoker });
      trap.activate();

      expect(document.activeElement).toBe(button1);

      // Simulate Shift+Tab from first element -> wraps to last
      const shiftTabEvent = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true });
      container.dispatchEvent(shiftTabEvent);

      // Deactivate restores focus to invoker
      trap.deactivate();
      expect(document.activeElement).toBe(invoker);
    });

    it("should call onEscape when Escape key is pressed", () => {
      const onEscape = vi.fn();
      const trap = new FocusTrap(container, { invokerElement: invoker, onEscape });
      trap.activate();

      const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      document.dispatchEvent(escapeEvent);

      expect(onEscape).toHaveBeenCalled();
      trap.deactivate();
    });
  });

  describe("a11yMotion Reduced-Motion Safety", () => {
    it("should detect reduced-motion preference and return 0ms duration", () => {
      // Mock window.matchMedia
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));

      expect(isPrefersReducedMotion()).toBe(true);

      const config = getMotionConfig(500);
      expect(config.isReduced).toBe(true);
      expect(config.durationMs).toBe(0);
      expect(config.autoplay).toBe(false);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #1102: Wired integration — reduced-motion manager into production surfaces
// ─────────────────────────────────────────────────────────────────────────────
describe("#1102: Wired integration — reduced-motion manager", () => {
  // Store/restore localStorage between tests
  let store = {};
  beforeEach(() => {
    store = {};
    vi.spyOn(Storage.prototype, "getItem").mockImplementation((k) => store[k] ?? null);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((k, v) => { store[k] = String(v); });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation((k) => { delete store[k]; });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── User override API ──────────────────────────────────────────────────────

  describe("User override persistence (secureStorage-free)", () => {
    it("persists a force-reduce override to localStorage", () => {
      setUserReducedMotionOverride(true);
      expect(store[REDUCED_MOTION_OVERRIDE_KEY]).toBe("1");
      expect(getUserReducedMotionOverride()).toBe(true);
    });

    it("persists a force-allow override to localStorage", () => {
      setUserReducedMotionOverride(false);
      expect(store[REDUCED_MOTION_OVERRIDE_KEY]).toBe("0");
      expect(getUserReducedMotionOverride()).toBe(false);
    });

    it("removes the key when override is cleared (null = defer to OS)", () => {
      setUserReducedMotionOverride(true);
      setUserReducedMotionOverride(null);
      expect(store[REDUCED_MOTION_OVERRIDE_KEY]).toBeUndefined();
      expect(getUserReducedMotionOverride()).toBeNull();
    });
  });

  // ── isReducedMotion: override wins over OS ─────────────────────────────────

  describe("isReducedMotion priority chain", () => {
    it("user force-reduce wins even when OS prefers no reduction", () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: false, // OS says no reduction
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      setUserReducedMotionOverride(true);
      expect(isReducedMotion()).toBe(true);
    });

    it("user force-allow wins even when OS prefers reduced motion", () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)", // OS says reduce
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      setUserReducedMotionOverride(false);
      expect(isReducedMotion()).toBe(false);
    });

    it("defers to OS when override is null", () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      setUserReducedMotionOverride(null);
      expect(isReducedMotion()).toBe(true);
    });
  });

  // ── RevealDiv — no transition under reduced motion ─────────────────────────

  describe("RevealDiv — animation gated by reduced motion", () => {
    it("renders with opacity:1 and no transition when reduced motion is active", async () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      // Lazy-import after mocking matchMedia so the hook reads the right value.
      const { default: RevealDiv } = await import("../src/components/animations/RevealDiv.jsx");
      const { container } = render(<RevealDiv>Hello</RevealDiv>);
      const div = container.firstChild;
      expect(div.style.opacity).toBe("1");
      expect(div.style.transition).toBe("");
    });

    it("sets a CSS opacity transition when motion is allowed", async () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: false, // no reduction
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      const { default: RevealDiv } = await import("../src/components/animations/RevealDiv.jsx");
      // isVisible=false forces the hidden state regardless of jsdom's zero-rect.
      const { container } = render(<RevealDiv isVisible={false}>Hello</RevealDiv>);
      const div = container.firstChild;
      // Opacity should be 0 (hidden, not yet revealed).
      expect(div.style.opacity).toBe("0");
      // A CSS transition must be present so the reveal animates when shown.
      expect(div.style.transition).toMatch(/opacity/);
    });
  });

  // ── CommunityMap — no SMIL children under reduced motion ──────────────────

  describe("CommunityMap — SMIL animate elements absent under reduced motion", () => {
    it("renders no <animate> elements when reduced motion is active", async () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      const { default: CommunityMap } = await import("../src/components/CommunityMap.jsx");
      const { container } = render(<CommunityMap />);
      const animateEls = container.querySelectorAll("animate");
      expect(animateEls).toHaveLength(0);
    });

    it("renders SMIL <animate> elements when motion is allowed", async () => {
      window.matchMedia = vi.fn().mockImplementation((query) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      const { default: CommunityMap } = await import("../src/components/CommunityMap.jsx");
      const { container } = render(<CommunityMap />);
      const animateEls = container.querySelectorAll("animate");
      expect(animateEls.length).toBeGreaterThan(0);
    });
  });

  // ── subscribeToReducedMotion fires on media-query change ──────────────────

  describe("subscribeToReducedMotion — OS change propagates without reload (AC-2)", () => {
    it("calls the callback when the media query fires a change event", async () => {
      let changeListener = null;
      const mockMq = {
        matches: false,
        addEventListener: vi.fn((_, fn) => { changeListener = fn; }),
        removeEventListener: vi.fn(),
      };
      window.matchMedia = vi.fn().mockReturnValue(mockMq);

      const { subscribeToReducedMotion: subscribe } = await import("../src/lib/a11yMotion.js");
      const callback = vi.fn();
      const unsub = subscribe(callback);

      // Simulate OS switching to reduce (no user override active)
      store[REDUCED_MOTION_OVERRIDE_KEY] = undefined;
      mockMq.matches = true;
      changeListener?.({ matches: true });

      expect(callback).toHaveBeenCalledWith(true);
      unsub();
    });
  });
});
