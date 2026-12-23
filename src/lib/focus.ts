/** Moves the focus to an element as it appears, in place of the button that made it appear and is gone, so a keyboard goes on from there and a screen reader reads it. */
export function focused(element: HTMLElement): void {
  element.focus();
}
