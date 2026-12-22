import type { TradeCharacteristic } from '../domain/trade-characteristics';
import { MultiValueFilter } from './MultiValueFilter';

interface Props {
  characteristic: TradeCharacteristic;
  /** Undefined selects every value, including values added later; [] selects none. */
  value: readonly (string | null)[] | undefined;
  onChange: (value: readonly (string | null)[] | undefined) => void;
  knownValues?: readonly string[];
  idPrefix?: string;
}

export function CharacteristicMultiFilter({
  characteristic,
  value,
  onChange,
  knownValues = [],
  idPrefix = 'custom-characteristic',
}: Props) {
  return (
    <MultiValueFilter
      id={`${idPrefix}-${characteristic.id}`}
      name={characteristic.name}
      options={[null, ...new Set([...characteristic.values, ...knownValues])]}
      optionLabel={(option) =>
        option === null
          ? '- (без значения)'
          : `${option}${characteristic.values.includes(option) ? '' : ' (из истории)'}`
      }
      value={value}
      onChange={onChange}
    />
  );
}
