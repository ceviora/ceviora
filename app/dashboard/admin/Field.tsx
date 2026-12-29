'use client';

import { useCallback, useRef, type ReactNode, type Ref } from 'react';
import { FIELD_ERROR, HINT, LABEL } from '../_shared/ui';

export interface FieldControlProps {
  id: string;
  'aria-required': 'true' | undefined;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
}

/**
 * A labelled form control: the label, an optional hint and an optional error, wired with `aria-describedby` /
 * `aria-invalid`. The control itself comes from `children`, which receives the attributes to spread on it.
 */
export function Field({
  id,
  label,
  hint,
  error,
  required = true,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string | undefined;
  required?: boolean;
  children: (props: FieldControlProps) => ReactNode;
}) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-err` : undefined;
  return (
    <div>
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <div className="mt-1">
        {children({
          id,
          'aria-required': required ? 'true' : undefined,
          'aria-invalid': error ? true : undefined,
          'aria-describedby':
            [errorId, hintId].filter(Boolean).join(' ') || undefined,
        })}
      </div>
      {hint && (
        <p id={hintId} className={HINT}>
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className={FIELD_ERROR}>
          {error}
        </p>
      )}
    </div>
  );
}

/** A group of repeated rows (a fieldset): legend, hint, the rows, then the error. */
export function Group({
  id,
  legend,
  hint,
  error,
  groupRef,
  children,
}: {
  id: string;
  legend: string;
  hint: string;
  error?: string | undefined;
  groupRef?: Ref<HTMLFieldSetElement>;
  children: ReactNode;
}) {
  return (
    <fieldset
      ref={groupRef}
      tabIndex={-1}
      aria-describedby={[error ? `${id}-err` : null, `${id}-hint`]
        .filter(Boolean)
        .join(' ')}
      className="space-y-2"
    >
      <legend className={LABEL}>{legend}</legend>
      <p id={`${id}-hint`} className={HINT}>
        {hint}
      </p>
      {children}
      {error && (
        <p id={`${id}-err`} className={FIELD_ERROR}>
          {error}
        </p>
      )}
    </fieldset>
  );
}

/**
 * Focus by name: `register('slug')` is a ref callback for the control, `focus('slug')` moves the focus to it (the
 * first invalid field after a failed submit, the add button after a row is removed).
 */
export function useFocusRegistry() {
  const nodes = useRef<Record<string, HTMLElement | null>>({});
  const register = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      nodes.current[key] = el;
    },
    []
  );
  const focus = useCallback((key: string) => nodes.current[key]?.focus(), []);
  return { register, focus };
}
