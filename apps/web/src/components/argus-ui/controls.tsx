"use client";

import { useT } from "@/lib/i18n";
import { useId, type ComponentProps, type ReactNode } from "react";
import { ChevronDown, X } from "lucide-react";

import { Button as BaseButton } from "@/components/ui/button";
import { Input as BaseInput } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const variants = {
  default: "border border-black/5 bg-primary text-primary-foreground hover:bg-primary/85 shadow-[inset_0_1px_0_#ffffff38]",
  secondary: "border bg-background text-foreground hover:bg-accent",
  outline: "border border-input bg-transparent text-foreground hover:bg-accent",
  ghost: "text-muted-foreground hover:text-foreground hover:bg-accent",
  destructive: "border border-destructive/15 bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/10 dark:hover:bg-destructive/20",
};

export type ButtonProps = Omit<ComponentProps<"button">, "size"> & {
  variant?: keyof typeof variants;
  size?: "sm" | "md" | "lg" | "icon";
  icon?: ReactNode;
  iconPosition?: "start" | "end";
};

export function Button({ variant = "default", size = "md", children, icon, iconPosition, type = "button", className, ...props }: ButtonProps) {
  return (
    <BaseButton type={type} variant={variant} size={size === "md" ? "default" : size}
      className={cn("min-w-0 max-w-full transition-colors font-medium", variants[variant],
        size === "lg" && "h-11", size === "sm" && "text-[13px]", className)} {...props}>
      {iconPosition !== "end" && icon}{children}{iconPosition === "end" && icon}
    </BaseButton>
  );
}

export type InputProps = Omit<ComponentProps<"input">, "size"> & {
  size?: "sm" | "md" | "lg";
  onValueChange?: (value: string) => void;
  start?: ReactNode;
  end?: ReactNode;
  clearable?: boolean;
  clearLabel?: string;
};

export function Input({
  type = "text", size = "md", value, start, end, className, onChange, onValueChange,
  disabled, clearable = false, clearLabel, ...props
}: InputProps) {
  const t = useT();
  const canClear = type !== "password" && (clearable || !!clearLabel) && !!onValueChange && !!value && !disabled;
  const input = (
    <BaseInput type={type} value={value} disabled={disabled}
      className={cn("control h-9 rounded-lg disabled:opacity-50 focus-visible:ring-primary/20 focus-visible:ring-3",
        size === "lg" && "h-11", size === "sm" && "h-8",
        start && "pl-10", (canClear || end) && "pr-10", !start && !end && !clearLabel && !clearable && className)}
      onChange={(event) => {
        onChange?.(event);
        onValueChange?.(event.target.value);
      }} {...props} />
  );
  if (!start && !end && !clearLabel && !clearable) return input;

  return (
    <span className={cn("relative flex w-full min-w-0 items-center", className)}>
      {start && <span className="pointer-events-none absolute left-3 text-muted-foreground [&_svg]:size-4">{start}</span>}
      {input}
      {end ? <span className="absolute right-1">{end}</span> : canClear && (
        <Button type="button" variant="ghost" size="sm" aria-label={clearLabel || t("Clear")}
          className="absolute right-1 size-7 px-0!" onClick={(event) => {
            event.currentTarget.parentElement?.querySelector("input")?.focus();
            onValueChange("");
          }}><X aria-hidden="true" /></Button>
      )}
    </span>
  );
}

interface SelectProps {
  label: string;
  value: string;
  options: { value: string; label: string; disabled?: boolean }[];
  onValueChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

export function Select({ label, options, value, onValueChange, disabled, placeholder, className }: SelectProps) {
  const t = useT();
  const id = useId();
  return (
    <label htmlFor={id} className={cn("field", className)}>
      {label}
      <span className="relative flex min-w-0 items-center">
        <select id={id} disabled={disabled} className="control h-11 appearance-none truncate pr-9 font-normal"
          value={value} onChange={(event) => onValueChange(event.target.value)}>
          {!options.some((item) => item.value === value) && <option disabled value={value}>{placeholder || t("Select…")}</option>}
          {options.map((item) => <option className="bg-background" value={item.value} disabled={item.disabled} key={item.value}>{item.label}</option>)}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
      </span>
    </label>
  );
}

export function Checkbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-sm">
    <input type="checkbox" className="size-4 accent-primary" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    {label}
  </label>;
}
