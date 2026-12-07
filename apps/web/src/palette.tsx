// The command palette (Cmd/Ctrl+K): navigation and actions, by keyboard.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { type Command, filterCommands } from './commands.ts';
import { Modal } from './modal.tsx';

export function CommandPalette({
  open,
  onClose,
  onRun,
}: {
  open: boolean;
  onClose: () => void;
  onRun: (command: Command) => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const found = useMemo(() => filterCommands(query), [query]);
  const current = Math.min(active, Math.max(0, found.length - 1));

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      queueMicrotask(() => input.current?.focus());
    }
  }, [open]);

  const run = (command: Command | undefined) => {
    if (command === undefined) return;
    onClose();
    onRun(command);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      label="Command palette"
      className="m-auto mt-[12vh] w-[min(34rem,calc(100vw-1.5rem))] rounded-xl border border-line bg-surface p-0 text-ink shadow-2xl"
    >
      <div className="p-3">
        <label htmlFor={`${listId}-q`} className="sr-only">
          Type a command
        </label>
        <input
          id={`${listId}-q`}
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={found[current] ? `${listId}-${found[current].id}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder="Type a command…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((current + 1) % Math.max(1, found.length));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((current - 1 + found.length) % Math.max(1, found.length));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              run(found[current]);
            }
          }}
          className="min-h-11 w-full rounded-md border border-line bg-bg px-3 text-ink placeholder:text-muted"
        />
      </div>
      {found.length === 0 ? (
        <p role="status" className="px-5 pb-4 text-muted">
          No command matches.
        </p>
      ) : (
        <div
          id={listId}
          role="listbox"
          aria-label="Commands"
          className="max-h-[50vh] overflow-auto p-2 pt-0"
        >
          {found.map((command, index) => (
            <div
              key={command.id}
              id={`${listId}-${command.id}`}
              role="option"
              aria-selected={index === current}
              tabIndex={-1}
              onMouseEnter={() => setActive(index)}
              onClick={() => run(command)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') run(command);
              }}
              className={`flex min-h-11 cursor-pointer items-center rounded-md px-3 ${
                index === current ? 'bg-surface-2' : ''
              }`}
            >
              {command.label}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
