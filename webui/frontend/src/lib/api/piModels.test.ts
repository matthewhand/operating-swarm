import { afterEach, expect, it, vi } from 'vitest'
import * as client from './client'
import { fetchCliModels } from './settings'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('resolves Pi discovery after a provisional response', async () => {
  vi.useFakeTimers()
  const get = vi.spyOn(client, 'apiGet')
    .mockResolvedValueOnce({ cli: 'pi', models: [], warning: 'pi: background probe in flight' })
    .mockResolvedValueOnce({ cli: 'pi', models: ['provider/available'] })
  const request = fetchCliModels('pi')
  await vi.runAllTimersAsync()
  expect((await request).models).toEqual(['provider/available'])
  expect(get).toHaveBeenCalledTimes(2)
})

it('stops polling and reports a pending Pi catalogue truthfully', async () => {
  vi.useFakeTimers()
  const get = vi.spyOn(client, 'apiGet').mockResolvedValue({
    cli: 'pi', models: [], warning: 'pi: background probe in flight',
  })
  const request = fetchCliModels('pi')
  await vi.runAllTimersAsync()
  expect((await request).warning).toContain('has not finished')
  expect(get).toHaveBeenCalledTimes(7)
})
