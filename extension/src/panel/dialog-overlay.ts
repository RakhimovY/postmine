/**
 * A website Modal (the one modal shell, src/components/ui/modal.tsx) portals its backdrop into this document. While one is
 * open the frame must span the window (the content script expands it), so this reports each change of "a modal is open"
 * once. Popovers and menus are not modals: they stay in the panel column.
 */
export function watchDialogs(onChange: (open: boolean) => void): () => void {
  let open = false;
  const observer = new MutationObserver(() => {
    const next = document.querySelector('.pm-dialog-overlay, .pm-drawer-overlay') !== null;
    if (next === open) return;
    open = next;
    onChange(next);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    if (open) onChange(false);
  };
}
