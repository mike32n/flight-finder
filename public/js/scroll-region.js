function createScrollRegion({ viewport, rail, thumb, onScroll }) {
  let dragOffset = null;
  let dragPointerId = null;

  const endDrag = () => {
    dragOffset = null;
    dragPointerId = null;
  };

  const cancelDrag = () => {
    const pointerId = dragPointerId;
    endDrag();
    if (pointerId !== null && rail.hasPointerCapture(pointerId)) {
      rail.releasePointerCapture(pointerId);
    }
  };

  const update = ({ enabled, hasContent, railHeight }) => {
    const hasOverflow =
      enabled &&
      hasContent &&
      viewport.scrollHeight > viewport.clientHeight + 1;

    rail.dataset.active = String(hasOverflow);
    rail.style.height = `${enabled && hasContent ? railHeight : 0}px`;

    if (!hasOverflow) {
      cancelDrag();
      thumb.style.height = "0px";
      thumb.style.transform = "translateY(0)";
      return;
    }

    const trackHeight = rail.clientHeight;
    const thumbHeight = Math.min(
      trackHeight,
      (trackHeight * viewport.clientHeight) / viewport.scrollHeight,
    );
    const thumbTravel = trackHeight - thumbHeight;
    const scrollTravel = viewport.scrollHeight - viewport.clientHeight;
    const thumbTop = (viewport.scrollTop / scrollTravel) * thumbTravel;

    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateY(${thumbTop}px)`;
  };

  const scrollToTrackPosition = (clientY, offset) => {
    const trackRect = rail.getBoundingClientRect();
    const thumbHeight = thumb.getBoundingClientRect().height;
    const thumbTravel = rail.clientHeight - thumbHeight;

    if (thumbTravel <= 0) return;

    const thumbTop = Math.max(
      0,
      Math.min(
        rail.clientHeight - thumbHeight,
        clientY - trackRect.top - offset,
      ),
    );
    const scrollTravel = viewport.scrollHeight - viewport.clientHeight;

    viewport.scrollTop = (thumbTop / thumbTravel) * scrollTravel;
  };

  const startDrag = (event) => {
    if (rail.dataset.active !== "true") return;

    event.preventDefault();
    const thumbRect = thumb.getBoundingClientRect();
    dragOffset =
      event.target === thumb
        ? event.clientY - thumbRect.top
        : thumbRect.height / 2;
    dragPointerId = event.pointerId;
    scrollToTrackPosition(event.clientY, dragOffset);
    rail.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event) => {
    if (dragOffset !== null) {
      scrollToTrackPosition(event.clientY, dragOffset);
    }
  };
  const forwardWheel = (event) => {
    if (rail.dataset.active !== "true") return;

    event.preventDefault();
    viewport.scrollTop += event.deltaY;
  };

  viewport.addEventListener("scroll", onScroll, { passive: true });
  rail.addEventListener("pointerdown", startDrag);
  rail.addEventListener("pointermove", moveDrag);
  rail.addEventListener("pointerup", endDrag);
  rail.addEventListener("pointercancel", cancelDrag);
  rail.addEventListener("lostpointercapture", endDrag);
  rail.addEventListener("wheel", forwardWheel, { passive: false });

  return {
    update,
    cancelDrag,
    destroy() {
      cancelDrag();
      viewport.removeEventListener("scroll", onScroll);
      rail.removeEventListener("pointerdown", startDrag);
      rail.removeEventListener("pointermove", moveDrag);
      rail.removeEventListener("pointerup", endDrag);
      rail.removeEventListener("pointercancel", cancelDrag);
      rail.removeEventListener("lostpointercapture", endDrag);
      rail.removeEventListener("wheel", forwardWheel);
    },
  };
}
