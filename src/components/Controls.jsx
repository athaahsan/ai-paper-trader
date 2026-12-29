import { useState } from 'react'
import * as Select from '@radix-ui/react-select'
import * as Tooltip from '@radix-ui/react-tooltip'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import './Controls.css'

export function Dropdown({ label, value, onChange, options, disabled, icon: Icon, lazy = false }) {
  // Radix normally mounts items even when closed. Defer the full session history.
  const [open, setOpen] = useState(false)
  const selected = options.find(option => option.value === value)
  return <Select.Root value={value} onValueChange={onChange} disabled={disabled} open={open} onOpenChange={setOpen}>
    <Select.Trigger className="dropdown-trigger" aria-label={label}>
      {Icon && <Icon size={15} className="dropdown-leading" />}
      <Select.Value>{selected?.label}</Select.Value>
      <Select.Icon asChild><ChevronDown className="dropdown-chevron" size={15} /></Select.Icon>
    </Select.Trigger>
    {(!lazy || open) && <Select.Portal>
      <Select.Content className="dropdown-menu" position="popper" align="start" sideOffset={6} collisionPadding={10}>
        <Select.ScrollUpButton className="dropdown-scroll"><ChevronUp size={14} /></Select.ScrollUpButton>
        <Select.Viewport className="dropdown-list">
          {options.map(({ value, label, icon: ItemIcon, color }) =>
            <Select.Item className="dropdown-option" key={value} value={value} textValue={label}>
              {ItemIcon && <ItemIcon size={15} />}
              {color && <span className="dropdown-dot" style={{ backgroundColor: color }} />}
              <Select.ItemText>{label}</Select.ItemText>
              <Select.ItemIndicator className="dropdown-check"><Check size={15} strokeWidth={2.5} /></Select.ItemIndicator>
            </Select.Item>)}
        </Select.Viewport>
        <Select.ScrollDownButton className="dropdown-scroll"><ChevronDown size={14} /></Select.ScrollDownButton>
      </Select.Content>
    </Select.Portal>}
  </Select.Root>
}

export function Hint({ text, children }) {
  if (!text) return children
  return <Tooltip.Root delayDuration={300}>
    <Tooltip.Trigger asChild tabIndex={0} className="hint-target">{children}</Tooltip.Trigger>
    <Tooltip.Content className="hint" sideOffset={7} collisionPadding={10}>
      {text}<Tooltip.Arrow width={10} height={5} />
    </Tooltip.Content>
  </Tooltip.Root>
}
