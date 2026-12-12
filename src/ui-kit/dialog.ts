export const supportsCommandFor = typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;

export function openModalDialog(id: string): void {
  const el = document.getElementById(id) as HTMLDialogElement | null;
  if (el && !el.open) el.showModal();
}

export function closeModalDialog(id: string): void {
  const el = document.getElementById(id) as HTMLDialogElement | null;
  if (el?.open) el.close();
}
