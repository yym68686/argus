"use client";

import { GlassButton, type GlassButtonProps } from "@/components/liquid-glass/glass-button";
import { GlassInput, type GlassInputProps } from "@/components/liquid-glass/glass-input";
import { GlassSelect, type GlassSelectProps } from "@/components/liquid-glass/glass-select";
import { cn } from "@/lib/utils";

// The documented tinted button presets; the kit owns all drawing and interaction styles.
const tones = {
  default: "bg-blue-600 text-white",
  secondary: "bg-neutral-200 text-neutral-900 dark:bg-neutral-700 dark:text-white",
  outline: "bg-white text-neutral-900 dark:bg-neutral-800 dark:text-white",
  ghost: "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-white",
  destructive: "bg-red-600 text-white",
};

export type ButtonProps = GlassButtonProps & { variant?: keyof typeof tones };

export function Button({ variant = "default", className, size = "md", ...props }: ButtonProps) {
  return (
    <GlassButton
      material="tinted"
      pull={false}
      size={size}
      className={cn(
        "min-w-0",
        tones[variant],
        className,
      )}
      {...props}
    />
  );
}

export type InputProps = GlassInputProps;

export function Input({ type, className, clearable, onValueChange, ...props }: InputProps) {
  return (
    <GlassInput
      type={type}
      material="tinted"
      clearable={type !== "password" && (clearable ?? Boolean(onValueChange))}
      onValueChange={onValueChange}
      className={cn("w-full min-w-0 bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-white", className)}
      {...props}
    />
  );
}

type SelectProps = Omit<GlassSelectProps, "value" | "onValueChange"> & {
  value: string;
  onValueChange: (value: string) => void;
};

export function Select({ value, onValueChange, options, className, ...props }: SelectProps) {
  // Empty values have meaning in Argus, whereas null means no UI SDK selection.
  const keyFor = (option: string) => `argus:${option}`;
  return (
    <GlassSelect
      {...props}
      className={cn("w-full min-w-0", className)}
      options={options.map((option) => ({ ...option, value: keyFor(option.value) }))}
      value={options.some((option) => option.value === value) ? keyFor(value) : null}
      onValueChange={(selection) => {
        if (selection !== null) onValueChange(selection.slice("argus:".length));
      }}
    />
  );
}
