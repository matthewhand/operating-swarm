import { describe, expect, it, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ApiExactModelPicker } from '../ApiExactModelPicker'

describe('exact API slug on configured connection', () => {
  it('works with catalogue unavailable, displays exact hidden slug, resets explicitly', () => {
    const onCustom = vi.fn()
    const onProfile = vi.fn()
    const {rerender} = render(<ApiExactModelPicker models={[]} profile="connection" custom="" onCustom={onCustom} onProfile={onProfile} />)
    fireEvent.change(screen.getByLabelText('Model'), {target:{value:'__exact_model__'}})
    fireEvent.change(screen.getByLabelText('Exact model ID'), {target:{value:'hidden/model'}})
    fireEvent.click(screen.getByText('Apply'))
    expect(onCustom).toHaveBeenCalledWith('hidden/model')
    expect(onProfile).not.toHaveBeenCalled()
    rerender(<ApiExactModelPicker models={[]} profile="connection" custom="hidden/model" onCustom={onCustom} onProfile={onProfile} />)
    expect(screen.getByLabelText('Model')).toHaveAttribute('title','hidden/model')
    fireEvent.change(screen.getByLabelText('Model'), {target:{value:''}})
    expect(onCustom).toHaveBeenLastCalledWith('')
  })
  it('typing does not change the selected connection and cancel leaves selection intact', () => {
    const onCustom = vi.fn()
    const onProfile = vi.fn()
    render(<ApiExactModelPicker models={[{id:'connection',label:'orchestration'},{id:'second',label:'delegation'}]} profile="connection" custom="" onCustom={onCustom} onProfile={onProfile} />)
    fireEvent.change(screen.getByLabelText('Model'), {target:{value:'__exact_model__'}})
    fireEvent.change(screen.getByLabelText('Exact model ID'), {target:{value:'sk-secret'}})
    expect(screen.getByText('Apply')).toBeDisabled()
    fireEvent.click(screen.getByText('Cancel'))
    expect(onCustom).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Model')).toHaveValue('connection')
    fireEvent.change(screen.getByLabelText('Model'), {target:{value:'second'}})
    expect(onProfile).toHaveBeenCalledWith('second')
  })
})
