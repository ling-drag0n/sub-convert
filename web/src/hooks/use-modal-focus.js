import { useEffect, useRef } from "react";

// 旧控制台的配置表单保留业务逻辑，补齐键盘焦点与 Escape 交互。
export function useModalFocus(open, onClose, rootRef) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const scope = rootRef.current;
    if (!open || !scope) return undefined;
    const documentRef = scope.ownerDocument;
    const previous = documentRef.activeElement;
    const previousOverflow = documentRef.body.style.overflow;
    documentRef.body.style.overflow = "hidden";
    const selector = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]';
    const dialog = scope.querySelector('[role="dialog"]');
    const elements = () => [...(dialog?.querySelectorAll(selector) || [])].filter((element) => element.getClientRects().length);
    elements()[0]?.focus();
    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current?.();
      }
      if (event.key !== "Tab") return;
      const items = elements();
      if (!items.length) return;
      if (event.shiftKey && documentRef.activeElement === items[0]) {
        event.preventDefault();
        items.at(-1).focus();
      } else if (!event.shiftKey && documentRef.activeElement === items.at(-1)) {
        event.preventDefault();
        items[0].focus();
      }
    }
    documentRef.addEventListener("keydown", onKeyDown);
    return () => {
      documentRef.body.style.overflow = previousOverflow;
      documentRef.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [open, rootRef]);
}
