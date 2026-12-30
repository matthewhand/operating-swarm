import type { SelectHTMLAttributes } from 'react'
import { ChevronDown } from 'lucide-react'
import './modelSelect.css'

/** Real native select for keyboard/mobile, separate visual label for reliable ellipsis. */
export function ModelSelect({ label, children, className, ...props }:
  SelectHTMLAttributes<HTMLSelectElement> & { label: string }) {
  return (
    <span className="os-model-select" title={label}>
      <span className="os-model-select__label" aria-hidden="true">{label}</span>
      <ChevronDown className="os-model-select__chevron" aria-hidden="true" />
      <select {...props} title={label} className={className}>{children}</select>
    </span>
  )
}
