import { ChevronDown, Minus } from 'lucide-react';
import { useState } from 'react';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

type Props<T extends string | null> = {
  id: string;
  name: string;
  options: readonly T[];
  optionLabel: (option: T) => string;
  disabledOptions?: readonly T[];
  disabled?: boolean;
  emptyLabel?: string;
} & (
  | {
      showSelected: true;
      value: readonly T[];
      onChange: (value: readonly T[]) => void;
    }
  | {
      showSelected?: false;
      /** An unfiltered column includes future values too. */
      value: readonly T[] | undefined;
      onChange: (value: readonly T[] | undefined) => void;
    }
);

export function MultiValueFilter<T extends string | null>({
  id,
  name,
  options,
  optionLabel,
  disabledOptions = [],
  disabled,
  emptyLabel = 'Ничего не выбрано',
  showSelected,
  value,
  onChange,
}: Props<T>) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<readonly T[]>([]);
  const [search, setSearch] = useState('');
  const available = options.filter(
    (option) => !disabledOptions.includes(option),
  );
  const selected =
    value === undefined
      ? available
      : value.filter((option) => available.includes(option));
  const allSelected =
    available.length > 0 && available.every((option) => draft.includes(option));
  const partlySelected = !allSelected && draft.length > 0;
  const label = showSelected
    ? selected.map(optionLabel).join(', ') || emptyLabel
    : selected.length === available.length
      ? 'Все значения'
      : !selected.length
        ? 'Ничего не выбрано'
        : `Выбрано ${selected.length} из ${available.length}`;

  function changeOpen(next: boolean) {
    if (next) {
      setDraft(selected);
      setSearch('');
    }
    setOpen(next);
  }

  const visibleOptions = options.filter((option) =>
    optionLabel(option)
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );

  function apply() {
    const next = showSelected
      ? draft.filter((option) => available.includes(option))
      : available.filter((option) => draft.includes(option));
    if (!showSelected && next.length === available.length) onChange(undefined);
    else onChange(next);
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          disabled={disabled || !options.length}
          type="button"
          size="sm"
          variant="outline"
          aria-label={showSelected ? name : `Фильтр: ${name}`}
          title={showSelected ? label : undefined}
          className="w-full min-w-32 justify-between bg-white font-normal"
        >
          <span className="truncate">{label}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto bg-white p-0"
        aria-label={`Значения: ${name}`}
      >
        <form
          className="grid min-w-0 grid-cols-1 gap-3 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            apply();
          }}
        >
          <h4 className="text-sm font-medium">{name}</h4>
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Поиск значений…"
            aria-label={`Поиск значений: ${name}`}
            className="h-8 bg-white text-xs"
          />
          <div className="flex items-center justify-between gap-3 border-b pb-3">
            <Label className="flex cursor-pointer items-center gap-2 font-normal">
              <span className="relative inline-flex">
                <Checkbox
                  disabled={!available.length}
                  checked={
                    allSelected
                      ? true
                      : partlySelected
                        ? 'indeterminate'
                        : false
                  }
                  onCheckedChange={(checked) =>
                    setDraft(checked === true ? available : [])
                  }
                  className="data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground [&[data-state=indeterminate]_svg]:hidden"
                />
                {partlySelected && (
                  <Minus
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 size-4 p-0.5 text-primary-foreground"
                  />
                )}
              </span>
              Выбрать все
            </Label>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!draft.length}
              onClick={() => setDraft([])}
            >
              Снять все
            </Button>
          </div>
          <fieldset
            className="grid max-h-60 min-w-0 grid-cols-1 gap-3 overflow-y-auto py-1"
            aria-label={`Значения: ${name}`}
          >
            {visibleOptions.map((option, index) => (
              <Label
                key={option === null ? 'missing' : `value:${option}`}
                className="flex cursor-pointer items-start gap-2 text-sm leading-5 font-normal has-disabled:cursor-not-allowed has-disabled:opacity-50"
              >
                <Checkbox
                  id={`${id}-option-${index}`}
                  disabled={disabledOptions.includes(option)}
                  checked={draft.includes(option)}
                  onCheckedChange={(checked) =>
                    setDraft((current) =>
                      checked === true
                        ? [...current.filter((item) => item !== option), option]
                        : current.filter((item) => item !== option),
                    )
                  }
                  className="mt-0.5"
                />
                <span className="min-w-0 break-words">
                  {optionLabel(option)}
                </span>
              </Label>
            ))}
            {!visibleOptions.length && (
              <p role="status" className="py-3 text-xs text-muted-foreground">
                Значения не найдены
              </p>
            )}
          </fieldset>
          {search.trim() && (
            <p className="text-xs text-muted-foreground">
              «Выбрать все» и «Снять все» действуют на весь список.
            </p>
          )}
          <div className="flex justify-end gap-2 border-t pt-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Применить
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
