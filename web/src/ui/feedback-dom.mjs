import { FEEDBACK_TONES, feedbackRole } from "./feedback-model.mjs";

export function createFeedbackElement({ documentRef, message, tone, onClose }) {
  const spec = FEEDBACK_TONES[tone];
  const node = documentRef.createElement("div");
  node.className = `app-feedback app-feedback--${tone}`;
  node.setAttribute("role", feedbackRole(tone));
  node.setAttribute("aria-atomic", "true");
  const ns = "http://www.w3.org/2000/svg";
  const svg = documentRef.createElementNS(ns, "svg");
  for (const [name, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  })) svg.setAttribute(name, value);
  svg.classList.add("app-feedback-icon");
  if (spec.circle) {
    const circle = documentRef.createElementNS(ns, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "10");
    svg.append(circle);
  }
  for (const value of spec.paths) {
    const path = documentRef.createElementNS(ns, "path");
    path.setAttribute("d", value);
    svg.append(path);
  }
  const text = documentRef.createElement("span");
  text.className = "app-feedback-content";
  text.textContent = message;
  node.append(svg, text);
  if (onClose) {
    const close = documentRef.createElement("button");
    close.type = "button";
    close.className = "app-feedback-close";
    close.setAttribute("aria-label", "关闭提示");
    close.textContent = "×";
    close.addEventListener("click", onClose);
    node.append(close);
  }
  return node;
}

export function renderFeedback(region, message, tone = "danger") {
  region.replaceChildren();
  if (message) {
    region.append(createFeedbackElement({
      documentRef: region.ownerDocument,
      message,
      tone,
    }));
  }
}
