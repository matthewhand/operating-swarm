import { expect, type Locator, type TestInfo } from '@playwright/test'

/** Retain measured hit regions even when a small target fails acceptance. */
export async function assertTouchTargets(
  info: TestInfo, targets: Record<string, Locator>, name: string,
) {
  const measured = Object.fromEntries(await Promise.all(
    Object.entries(targets).map(async ([label, target]) => [label, await target.boundingBox()]),
  ))
  await info.attach(name, {
    body: Buffer.from(JSON.stringify(measured, null, 2)), contentType: 'application/json',
  })
  for (const [label, bounds] of Object.entries(measured)) {
    expect.soft(bounds, label).not.toBeNull()
    if (bounds) {
      expect.soft(bounds.width, label + ' width').toBeGreaterThanOrEqual(44)
      expect.soft(bounds.height, label + ' height').toBeGreaterThanOrEqual(44)
      const viewport = targets[label].page().viewportSize()
      expect.soft(viewport, label + ' viewport').not.toBeNull()
      if (viewport) {
        expect.soft(bounds.x, label + ' left edge').toBeGreaterThanOrEqual(0)
        expect.soft(bounds.x + bounds.width, label + ' right edge').toBeLessThanOrEqual(viewport.width)
      }
    }
  }
}
