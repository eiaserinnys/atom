import { useId, type ReactNode } from "react";

export const CONFIG_CONTROL_CLASS = "px-3 py-1.5 text-sm rounded-none border border-border bg-background text-foreground disabled:opacity-50 disabled:cursor-not-allowed";

interface ConfigFieldProps {
  label: string;
  type?: "text" | "password";
  placeholder?: string;
  value: string;
  disabled?: boolean;
  name?: string;
  autoComplete?: string;
  maxLength?: number;
  onChange: (value: string) => void;
}
export function ConfigField({ label, type = "text", placeholder = "", value, disabled, name, autoComplete, maxLength, onChange }: ConfigFieldProps) {
  const id = useId();
  return (
    <div className="mb-3">
      <label htmlFor={id} className="block text-[13px] text-muted-foreground mb-1">{label}</label>
      <input
        id={id}
        type={type}
        className={`w-full ${CONFIG_CONTROL_CLASS}`}
        placeholder={placeholder}
        name={name}
        autoComplete={autoComplete}
        maxLength={maxLength}
        value={value}
        onChange={event => onChange(event.target.value)}
        disabled={disabled}
      />
    </div>
  );
}

interface ConfigActionButtonProps {
  children: ReactNode;
  disabled?: boolean;
  tone?: "brand" | "danger" | "secondary";
  title?: string;
  submit?: boolean;
  'aria-label'?: string;
  'aria-expanded'?: boolean;
  onClick?: () => void;
}

export function ConfigActionButton({ children, disabled, tone = "brand", title, submit, onClick, 'aria-label': ariaLabel, 'aria-expanded': ariaExpanded }: ConfigActionButtonProps) {
  const color = tone === "brand"
    ? "bg-brand text-primary-foreground"
    : tone === "danger"
      ? "bg-node-error text-primary-foreground"
      : "outline outline-1 -outline-offset-1 outline-border bg-transparent text-foreground hover:bg-muted";
  return (
    <button
      className={`px-4 py-2 text-sm font-medium rounded-none ${color} ${tone === "secondary" ? "" : "hover:opacity-90"} disabled:opacity-50`}
      type={submit ? "submit" : undefined}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
    >
      {children}
    </button>
  );
}
