export function setText(element, value) {
  if (element) element.textContent = String(value ?? "");
}

export function setHidden(element, hidden) {
  if (element) element.hidden = Boolean(hidden);
}

export function setDisabled(element, disabled) {
  if (element) element.disabled = Boolean(disabled);
}

export function setPressed(element, pressed) {
  if (element) element.setAttribute("aria-pressed", String(Boolean(pressed)));
}

export function clearChildren(element) {
  if (element) element.replaceChildren();
}

export function renderEmpty(element, message, { tag = "span", className = "empty-state" } = {}) {
  if (!element) return;
  const node = element.ownerDocument.createElement(tag);
  node.className = className;
  node.textContent = message;
  element.replaceChildren(node);
}
