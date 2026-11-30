import { useEffect, useState, type ReactNode } from 'react';
import { Button, Field, Input, Modal } from '@/components/ui';

/** Kontextmenü an Mausposition – liegt inzwischen in den gemeinsamen UI-Bausteinen */
export { ContextMenu } from '@/components/ui';

/** Einfacher Eingabedialog */
export function PromptDialog({
  open,
  title,
  label,
  initial = '',
  confirmLabel = 'OK',
  onClose,
  onSubmit,
  children,
}: {
  open: boolean;
  title: string;
  label: string;
  initial?: string;
  confirmLabel?: string;
  onClose: () => void;
  onSubmit: (value: string) => void;
  children?: ReactNode;
}) {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    if (open) setValue(initial);
  }, [open, initial]);
  const submit = () => {
    if (!value.trim()) return;
    onSubmit(value.trim());
    onClose();
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={title}
      footer={
        <>
          <Button onClick={onClose}>Abbrechen</Button>
          <Button variant="primary" onClick={submit} disabled={!value.trim()}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <Field label={label}>
        <Input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
        />
      </Field>
      {children}
    </Modal>
  );
}
