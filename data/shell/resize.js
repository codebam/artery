/* SPDX-License-Identifier: MIT
 *
 * Resizing in the scrolling strip and for floating windows.
 *
 * Column edges are dragged by the gap between columns — a real element, so it
 * needs no compositor support at all. Floating windows resize by pixel deltas,
 * from either a pointer drag or the compositor's edge-resize forwarding.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */
/* ------------------------------------------------------------------------
 * Resizing
 * --------------------------------------------------------------------- */

/* Drag the edge between two columns. This only ever changes the column on its
 * left: the one on the right keeps its width and the strip shifts, which is
 * what makes the model predictable — nothing you are not touching changes
 * size. */
function beginColumnDrag(event, workspace, column) {
  /* Only the primary button starts a drag; a right or middle click on the
     divider must not capture the pointer or relayout the strip. Synthetic
     events with no button field are treated as the primary button. */
  if ((event.button ?? 0) !== 0) return;
  event.preventDefault();
  event.stopPropagation();

  const area = windowsAreaOf(workspace);
  const extent = area ? area.right - area.left : 0;
  if (extent <= 0) return;

  let last = event.clientX;
  const generation = treeGeneration;
  /* No strip DOM reference is kept across the drag: renderStrip builds a new
     strip element on every relayout, so holding the mousedown target's parent
     would only reach a detached node after the first frame. Keeping the
     workspace in state is what renderStrip reads to set `.dragging`. */
  columnDragWorkspace = workspace;
  let ended = false;

  const onMove = (move) => {
    if (ended) return;
    if (generation !== treeGeneration) {
      onUp();
      return;
    }
    const delta = move.clientX - last;
    if (delta === 0) return;
    last = move.clientX;

    const next = (column.width ?? COLUMN_WIDTHS[1]) + delta / extent;
    column.width = Math.max(0.1, Math.min(next, 1));
    gestureRelayout();
  };

  const onUp = () => {
    if (ended) return;
    ended = true;
    columnDragWorkspace = null;
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('blur', onBlur);
    /* A relayout either way: the class is drawn from the state cleared just
       above, so a drag whose idle timer has already fired — a hand that
       stopped moving before it let go — still needs one render to put the
       transitions back. */
    if (isGesturing()) endGesture();
    else relayoutAll();
  };
  const onBlur = () => onUp();

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('blur', onBlur);
}

/* Mod4 + right drag, forwarded by the compositor as a pixel delta and the
 * corner the hand took hold of.
 *
 * The corner is the compositor's answer to a question only it can see: which
 * half of the window the press landed in. Without it every drag was a pull on
 * the bottom right corner, so the two edges nearest the pointer in half the
 * grabs were the two that never moved. */
const RESIZE_EDGES = {
  'top': { west: false, north: true, horizontal: false, vertical: true },
  'top-left': { west: true, north: true, horizontal: true, vertical: true },
  'top-right': { west: false, north: true, horizontal: true, vertical: true },
  'bottom': { west: false, north: false, horizontal: false, vertical: true },
  'bottom-left': { west: true, north: false, horizontal: true, vertical: true },
  'bottom-right': { west: false, north: false, horizontal: true, vertical: true },
  'left': { west: true, north: false, horizontal: true, vertical: false },
  'right': { west: false, north: false, horizontal: true, vertical: false },
};

/* Anything unnamed is the bottom right, which is what a resize was before the
   corner was sent. */
function edgesOf(name) {
  return RESIZE_EDGES[name] ?? RESIZE_EDGES['bottom-right'];
}

/* Widen or narrow the column a window is in, as a fraction of the output.
 *
 * Columns do not share space: widening one does not take anything from its
 * neighbours, it makes the strip longer and shifts everything after it along.
 * That is the model — a column keeps the width it was given no matter what
 * happens elsewhere. */
function resizeColumn(workspace, id, dx, west) {
  if (!Number.isFinite(dx)) return false;
  const root = workspaceRoot(workspace);
  const column = root.children[columnIndexOf(workspace, id)];
  if (!column) return false;

  const area = windowsAreaOf(workspace);
  const extent = area ? area.right - area.left : 0;
  if (extent <= 0) return false;

  /* Dragging the left edge left widens the column: the strip has no fixed
     origin to pin the far edge against, so what the corner changes here is
     only which way the pointer has to go. */
  const growth = west ? -dx : dx;
  const next = (column.width ?? COLUMN_WIDTHS[1]) + growth / extent;
  column.width = Math.max(0.1, Math.min(next, 1));
  return true;
}

function resizeByDelta(id, dx, dy, edge) {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  /* A window in a covering state is drawn at the output's rect, not at its
     own saved float or column width. A resize while fullscreen or maximized
     must not mutate the floating rect hidden behind that state. */
  if (isFullscreen(id) || isMaximized(id)) return;
  const { west, north, horizontal, vertical } = edgesOf(edge);
  if (!horizontal) dx = 0;
  if (!vertical) dy = 0;

  /* A floating window resizes by simply becoming that much bigger — there are
     no siblings to take the space from. Clamped so a drag cannot shrink it to
     nothing and leave a window that can no longer be grabbed.

     A pull on the left or top edge moves the window as well as sizing it: the
     opposite edge is the one that has to stay put, and it only does if the
     corner behind the hand travels with the pointer. The clamp is applied to
     the size first and the move worked out from what the size actually became,
     so a drag that runs into the minimum stops rather than sliding the window
     across the desktop from an edge that can no longer move. The same applies
     to the maximum: the size is capped before x/y are derived, so dragging a
     west or north edge into maxsize pins the far edge instead of drifting. */
  const floating = floatingOf(id);
  if (floating) {
    const view = views.get(id);
    const minWidth = parseInt(view?.el?.style?.minWidth, 10) || 80;
    const minHeight = parseInt(view?.el?.style?.minHeight, 10) || 60;
    /* A positive finite maxsize from the window rule caps the window; min
       bounds still hold if a client's minimum is larger than its maximum. */
    const maxWidth = Number.isFinite(view?.maxWidth) && view.maxWidth > 0
      ? Math.max(minWidth, view.maxWidth) : Infinity;
    const maxHeight = Number.isFinite(view?.maxHeight) && view.maxHeight > 0
      ? Math.max(minHeight, view.maxHeight) : Infinity;
    let width = Math.max(minWidth, floating.width + (west ? -dx : dx));
    let height = Math.max(minHeight, floating.height + (north ? -dy : dy));
    /* Hyprland's keep_aspect_ratio: the window keeps the ratio it already
       has. The dimension the hand moved more drives, and the other follows
       from the ratio the window had before this step. Min and max bounds are
       applied together in width-space so the locked ratio survives both. */
    if (view?.keepAspectRatio && floating.width > 0 && floating.height > 0) {
      const ratio = floating.width / floating.height;
      const drivenWidth = Math.abs(width - floating.width) >=
        Math.abs(height - floating.height) ? width : height * ratio;
      const lo = Math.max(minWidth, minHeight * ratio);
      const hi = Math.max(lo, Math.min(maxWidth, maxHeight * ratio));
      width = Math.min(Math.max(drivenWidth, lo), hi);
      height = width / ratio;
    } else {
      width = Math.min(width, maxWidth);
      height = Math.min(height, maxHeight);
    }
    width = Math.max(1, snapI32(width) ?? floating.width);
    height = Math.max(1, snapI32(height) ?? floating.height);
    if (west) floating.x = snapI32(floating.x + (floating.width - width)) ?? floating.x;
    if (north) floating.y = snapI32(floating.y + (floating.height - height)) ?? floating.y;
    floating.width = width;
    floating.height = height;
    gestureRelayout();
    return;
  }

  /* In the strip, resizing adjusts the column's own width. */
  const ws = workspaceOf(id);
  if (ws === null) return;
  if (dx !== 0 && resizeColumn(ws, id, dx, west)) gestureRelayout();
}
