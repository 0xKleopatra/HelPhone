import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "../../hooks/useReducedMotion.js";

/**
 * RevealDiv — scroll-triggered reveal animation.
 *
 * Extracted from inline definition in App.jsx to avoid remounting on every
 * render. Each instance manages its own IntersectionObserver so the parent
 * does not need to maintain a visibleElements Set or index counter.
 *
 * When the user has prefers-reduced-motion or has set the app-level override,
 * the element is shown immediately with no translateY / opacity transition
 * (WCAG 2.3.3, issue #1102).
 *
 * Props
 * - children: content to reveal
 * - index: legacy prop (ignored, kept for backward compatibility)
 * - delay: optional transition delay in ms
 * - isVisible: optional controlled visibility flag (if provided, observer is bypassed)
 * - style, className, ...rest: passed to wrapper div
 */
export default function RevealDiv({
  children,
  index,
  delay = 0,
  isVisible,
  style,
  className,
  ...props
}) {
  const ref = useRef(null);
  const reduced = useReducedMotion();
  const [visible, setVisible] = useState(() => {
    // Reduced motion: start visible immediately — no reveal animation at all.
    if (reduced) return true;
    if (typeof isVisible === "boolean") return isVisible;
    return false;
  });

  // Sync controlled mode
  useEffect(() => {
    if (typeof isVisible === "boolean") setVisible(isVisible);
  }, [isVisible]);

  // When the OS preference or user override flips to reduced while mounted,
  // show the element immediately without waiting for the observer.
  useEffect(() => {
    if (reduced) setVisible(true);
  }, [reduced]);

  useEffect(() => {
    // Controlled mode — no observer needed
    if (typeof isVisible === "boolean") return;
    // Reduced motion — already visible, no observer needed
    if (reduced) return;

    const el = ref.current;
    if (!el) return;

    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;

    // Immediately show if already above the fold
    try {
      const rect = el.getBoundingClientRect();
      if (rect.top <= vh * 0.85) {
        setVisible(true);
        return;
      }
    } catch {
      // ignore
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            setVisible(true);
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -7% 0px" },
    );

    observer.observe(el);

    // Fallback: ensure content becomes visible even if observer fails
    const timeout = setTimeout(() => setVisible(true), 4500);

    return () => {
      observer.disconnect();
      clearTimeout(timeout);
    };
  }, [isVisible, reduced]);

  const mergedStyle = reduced
    ? {
        // No opacity fade, no translateY — content is immediately present.
        opacity: 1,
        transform: "none",
        ...style,
      }
    : {
        opacity: visible ? 1 : 0,
        transform: visible ? "none" : "translateY(30px)",
        transition: delay
          ? `opacity 1.05s cubic-bezier(0.22, 0.75, 0.2, 1) ${delay}ms, transform 1.05s cubic-bezier(0.22, 0.75, 0.2, 1) ${delay}ms`
          : "opacity 1.05s cubic-bezier(0.22, 0.75, 0.2, 1), transform 1.05s cubic-bezier(0.22, 0.75, 0.2, 1)",
        ...style,
      };

  return (
    <div
      ref={ref}
      data-reveal
      className={className}
      style={mergedStyle}
      {...props}
    >
      {children}
    </div>
  );
}
