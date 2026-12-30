/**
 * The top navbar's button cluster, MEASURED, so the band's edge tint can be
 * bounded by the cluster's own box.
 *
 * Why measured and not authored. The navbar's right-hand cluster is not a fixed
 * width: the #1942 declutter moved the settings cog out and put an edit-agent
 * dial in, capability-aware pickers mount or unmount themselves per seat kind,
 * and a label is as wide as the locale and the text scale make it. A gradient
 * stop written as a percentage of the band is therefore a guess that is wrong
 * the moment any of those move, and it fails invisibly — the tint still renders,
 * it is just reinforcing the wrong strip of bar.
 *
 * The two properties below are the cluster's left and right edges expressed in
 * px from the band's own left border edge, which is the coordinate the gradient
 * is painted in. Both edges come from the same measurement, so the deepened
 * region is the cluster's extent and not a number typed next to it.
 *
 * The band is a three-slot row, and the cluster only bounds ONE of its edges.
 * The other side of the band — the lead slot, plus the #2118 left group of
 * controls this seat cannot offer — moves for exactly the same reasons the
 * cluster does (a capability appearing or disappearing adds or removes a 44px
 * control), so the FREE SPACE between them is the quantity a layout rule needs
 * and it cannot be typed either. {@link NAVBAR_BAND_LEFT_END_VAR} publishes it
 * from the same measurement of the same box, in the same px coordinate, so a
 * stylesheet can bound a floating child of the band to the middle of the band
 * instead of the middle of the pane.
 */

import {
  HEADER_PILL_ROOM_ATTRIBUTE,
  headerPillRoom,
  pillFreeMiddlePx,
  readPillGapPx,
  rootFontPx,
} from './headerPillRoom'

/** px from the band's left edge to the cluster's left edge. */
export const NAVBAR_CLUSTER_INSET_VAR = '--os-navbar-cluster-inset'

/** px from the band's left edge to the cluster's right edge. */
export const NAVBAR_CLUSTER_END_VAR = '--os-navbar-cluster-end'

/**
 * px from the band's left edge to the right edge of the LAST thing the band
 * draws to the left of the cluster — its content-box start when it draws
 * nothing there, so "nothing there" is the padding rather than the border.
 */
export const NAVBAR_BAND_LEFT_END_VAR = '--os-navbar-band-left-end'

/** Both measured edges of the cluster, in px from the band's left edge. */
export interface NavbarClusterExtent {
  insetPx: number
  endPx: number
}

/**
 * The cluster's extent within `band`, or `null` when there is nothing to measure.
 *
 * `null` is the answer for every case where a guess would be worse than no
 * answer, and each is a real state rather than a defensive flourish:
 *
 *   - either element is absent (the header renders before its controls do)
 *   - the band has no width, so it has not been laid out yet
 *   - the cluster has no width, which is what a collapsed or hidden cluster
 *     measures as, and an empty box has no extent to bound a tint with
 *   - the edges do not land inside the band. The tint is painted on the band's
 *     own background, so a cluster measured against some other box would put the
 *     deep end outside the gradient it is supposed to terminate.
 *
 * Rounding is to whole px because that is the resolution the properties are
 * consumed at; sub-pixel edges would otherwise make the ramp start a fraction
 * of a pixel off the first button on some platforms and exactly on it on others.
 */
export function measureNavbarClusterExtent(
  band: Element | null,
  cluster: Element | null,
): NavbarClusterExtent | null {
  if (!band || !cluster) return null
  const bandBox = band.getBoundingClientRect()
  const clusterBox = cluster.getBoundingClientRect()
  if (!bandBox.width || !clusterBox.width) return null

  const insetPx = Math.round(clusterBox.left - bandBox.left)
  const endPx = Math.round(clusterBox.right - bandBox.left)
  if (insetPx < 0 || endPx > bandBox.width) return null
  if (endPx <= insetPx) return null
  return { insetPx, endPx }
}

/** The measured extent as the custom properties the stylesheet consumes. */
export function navbarClusterCustomProperty(extent: NavbarClusterExtent): Record<string, string> {
  return {
    [NAVBAR_CLUSTER_INSET_VAR]: `${extent.insetPx}px`,
    [NAVBAR_CLUSTER_END_VAR]: `${extent.endPx}px`,
  }
}

/**
 * Where the band's FREE horizontal space starts, in px from the band's left
 * edge: the right edge of the last child the band paints before the cluster,
 * floored at the band's own content-box start.
 *
 * Three cases the floor covers, and all three are real rather than defensive:
 *
 *   - the lead slot is mounted with `min-width: 0` and nothing in it on a
 *     phone, so it paints no width. The free space then begins at the band's
 *     padding, which is the first place a floating child could sit without
 *     hanging over the pane's edge.
 *   - a child that paints no width (`display: none`, or a zero-height slot) is
 *     skipped entirely rather than treated as a right edge at its own left.
 *   - a child laid out outside the band entirely — which is what a rail
 *     mirrored to the other side looks like mid-transition — is ignored, so a
 *     stale frame cannot publish an edge the band does not have.
 *
 * `null` is returned for every case where a guess would be worse than no
 * answer, matching {@link measureNavbarClusterExtent}: no band, no cluster, or
 * a band with no coordinate space. The caller removes the property on `null`,
 * and the stylesheet's own fallback is the pane-centred layout that shipped
 * before this existed.
 */
export function measureBandLeftGroupEnd(
  band: Element | null,
  cluster: Element | null,
): number | null {
  if (!band || !cluster) return null
  const bandBox = band.getBoundingClientRect()
  if (!bandBox.width) return null
  // The floor is the band's own content-box start, which needs its padding. A
  // caller may hand this function a stand-in rather than a live element — the
  // #2004 tests do exactly that — and `getComputedStyle` throws on one, so the
  // check is for "is this an Element" rather than a try/catch. A band whose
  // padding cannot be read floors at 0, which is the weaker answer; every band
  // the product renders is an Element, so that path is for stand-ins only.
  const paddingLeft =
    typeof Element !== 'undefined' && band instanceof Element
      ? Number.parseFloat(getComputedStyle(band).paddingLeft || '0')
      : 0
  const contentLeft = Number.isFinite(paddingLeft) ? paddingLeft : 0
  let right = contentLeft
  // A stand-in band has no children to read, so the walk is guarded the same way
  // and answers with the content-box floor alone. `HTMLCollection` is what a real
  // band has; anything else is a stand-in.
  const children =
    typeof HTMLCollection !== 'undefined' && band.children instanceof HTMLCollection
      ? Array.from(band.children)
      : []
  for (const child of children) {
    if (child === cluster) continue
    const b = child.getBoundingClientRect()
    if (!(b.width > 0) || !(b.height > 0)) continue
    if (b.right < bandBox.left - 1 || b.left > bandBox.right + 1) continue
    right = Math.max(right, b.right - bandBox.left)
  }
  // Never past the cluster's own left edge: an edge beyond it would describe a
  // free space that runs backwards, and a rule centring inside one would centre
  // outside the band.
  const ceiling = Math.round(cluster.getBoundingClientRect().left - bandBox.left)
  if (!Number.isFinite(ceiling)) return null
  return Math.max(0, Math.min(Math.round(right), ceiling))
}

/**
 * Publish the cluster's measured extent for as long as both elements are mounted.
 * Returns the teardown.
 *
 * Four things move the extent and all four are observed rather than assumed:
 * the cluster's own contents (a picker mounting changes its width), the band's
 * box (a rail collapse slides the cluster without resizing it), the viewport
 * (a resize moves both), and the left-group / cluster *nodes* (an agent switch
 * can mount or unmount a control without changing either box). The first two
 * are a ResizeObserver on each box, the third is a window listener, and the
 * fourth is a childList observer on the band — the same division {@link
 * import('./composerInset').publishDockClearance} makes for slide-without-resize,
 * plus the node swap ResizeObserver cannot see.
 *
 * Both cluster properties are REMOVED on teardown rather than zeroed, so "this band was
 * never measured" and "this band went away" both fall back to the stylesheet's
 * own default — which is a collapsed ramp, i.e. the flat #1701 tint — instead of
 * leaving a stale measurement behind for the next page to inherit. The
 * free-space property is removed on the same teardown, and on the same refusal.
 *
 * `scope` is where the band's own children read the extent from. It is optional
 * so that the original two-argument call keeps the shipped behaviour exactly:
 * the document only, which is what the #2004 gradient stops need. It is passed
 * by `ChatHeader` because the band's floating badge is a child of
 * `.os-chat-header__layer`, not of the band, and a badge that reads the
 * document reads whichever header measured last — right when the page has one
 * header, and wrong the moment it has two. */
export function publishNavbarClusterExtent(
  band: Element | null,
  cluster: Element | null,
  scope?: HTMLElement | null,
): () => void {
  const root = document.documentElement
  // Where the band's OWN children read the extent from. The document is the
  // default because that is where the #2004 gradient stops are painted, and
  // because a caller that mounts a header and nothing else must keep the
  // shipped behaviour. A caller that also has the band's layer passes it, and
  // then the floating badge inside that layer reads THAT band's extent rather
  // than whichever header on the page measured last.
  const own = scope && scope !== root ? scope : null
  const roomHost = own ?? root
  const targets = own ? [root, own] : [root]
  const set = (name: string, value: string | null) => {
    for (const el of targets) {
      if (value === null) el.style.removeProperty(name)
      else el.style.setProperty(name, value)
    }
  }

  const apply = () => {
    const extent = measureNavbarClusterExtent(band, cluster)
    if (!extent) {
      set(NAVBAR_CLUSTER_INSET_VAR, null)
      set(NAVBAR_CLUSTER_END_VAR, null)
    } else {
      for (const [name, value] of Object.entries(navbarClusterCustomProperty(extent))) {
        set(name, value)
      }
    }
    // The free space's start is measured on its own, and independently refused:
    // a cluster that measures fine is not a promise that the rest of the band
    // has been laid out, and publishing one edge while guessing the other is
    // how a floating child ends up centred in a space that does not exist.
    const leftEndPx = measureBandLeftGroupEnd(band, cluster)
    set(NAVBAR_BAND_LEFT_END_VAR, leftEndPx === null ? null : `${leftEndPx}px`)
    // Auto mode reads this attribute. It has to be written here, on the same
    // pass as the two edges, or the pill would hide the name against a free
    // middle that has already moved. A scoped publish owns the layer only:
    // stamping the document as well would hide every other header on the page
    // behind whichever band measured last.
    const fontPx = rootFontPx(root)
    const gapPx = readPillGapPx(own ?? root, fontPx)
    const freePx = pillFreeMiddlePx(
      extent ? extent.insetPx : null,
      leftEndPx,
      gapPx,
    )
    const room = headerPillRoom(freePx, fontPx)
    if (room === null) roomHost.removeAttribute(HEADER_PILL_ROOM_ATTRIBUTE)
    else roomHost.setAttribute(HEADER_PILL_ROOM_ATTRIBUTE, room)
    if (own) root.removeAttribute(HEADER_PILL_ROOM_ATTRIBUTE)
  }

  apply()

  const ObserverCtor = typeof ResizeObserver !== 'undefined' ? ResizeObserver : null
  const observer = ObserverCtor ? new ObserverCtor(apply) : null
  if (observer) {
    if (cluster) observer.observe(cluster)
    // The band's own box matters as much as the cluster's: collapsing the rail
    // moves the cluster's left edge without changing its width.
    if (band) observer.observe(band)
  }
  // Agent switch can replace a left-group or cluster child without resizing
  // either observed box. The room stamp has to follow that node change.
  // Stand-in bands from the #2004 tests are not Nodes; skip them rather than
  // throw, matching measureBandLeftGroupEnd's own stand-in guard.
  const MutationCtor = typeof MutationObserver !== 'undefined' ? MutationObserver : null
  const mutations =
    MutationCtor && band instanceof Node ? new MutationCtor(apply) : null
  mutations?.observe(band as Node, { childList: true, subtree: true })
  window.addEventListener('resize', apply)

  return () => {
    observer?.disconnect()
    mutations?.disconnect()
    window.removeEventListener('resize', apply)
    set(NAVBAR_CLUSTER_INSET_VAR, null)
    set(NAVBAR_CLUSTER_END_VAR, null)
    set(NAVBAR_BAND_LEFT_END_VAR, null)
    roomHost.removeAttribute(HEADER_PILL_ROOM_ATTRIBUTE)
  }
}
