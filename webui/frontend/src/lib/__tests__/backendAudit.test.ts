import { describe, expect, it } from 'vitest'
import { recentReportedModels, type BackendAuditRow } from '../backendAudit'
import { catalogueRows } from '../modelCatalogue'

const at = '2026-12-29T00:00:00Z'
const row = (over: Partial<BackendAuditRow>): BackendAuditRow => ({
  id: 'receipt', source: 'assistant_turn', seat: 'api_agent', at,
  status: 'completed', gateway: 'primary', ...over,
})

describe('recent reported models', () => {
  it('only projects confirmed in-scope model reports in newest-first order', () => {
    const catalogue = catalogueRows({
      profiles: [
        { id: 'route-alias', model: 'exact-model' },
        { id: 'model-b', model: 'model-b' },
        { id: 'failed-model', model: 'failed-model' },
        { id: 'foreign-profile', model: 'foreign-model', namespace: 'cli' },
      ],
      extraIds: ['default', 'unverified'],
      includeRoutingLabels: true,
    })
    expect(recentReportedModels([
      row({ actual_model: 'outside-catalogue' }),
      row({ actual_model: 'exact-model' }),
      row({ actual_model: 'exact-model' }),
      row({ actual_model: 'model-b', at: null }),
      row({ actual_model: 'model-b', gateway: 'fallback' }),
      row({ actual_model: 'failed-model', status: 'failed' }),
      row({ actual_model: 'default' }),
      row({ actual_model: 'route-alias' }),
      row({ actual_model: 'foreign-model' }),
      row({ actual_model: 'unverified' }),
      row({ requested_model: 'failed-model', recorded_model: 'failed-model' }),
      row({ source: 'provider_switch', actual_model: 'failed-model' }),
    ], catalogue)).toEqual(['exact-model', 'model-b'])
  })

  it('keeps the existing limit after excluding unavailable models', () => {
    const available = Array.from({length: 8}, (_, i) => 'model-' + i)
    const catalogue = available.map(id => ({ id, isConcreteModel: true }))
    expect(recentReportedModels([
      row({ actual_model: 'unavailable' }),
      ...available.map(id => row({ actual_model: id })),
    ], catalogue)).toEqual(available.slice(0, 6))
  })
})
