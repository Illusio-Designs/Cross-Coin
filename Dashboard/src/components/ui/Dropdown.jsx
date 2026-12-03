import BoardChoice from './BoardChoice';

export default function Dropdown({ className, ...props }) {
  return (
    <BoardChoice
      {...props}
      coerceValue
      className={['dropdown-wrapper', className].filter(Boolean).join(' ')}
      triggerClassName="dropdown-trigger boardui-choice-trigger"
    />
  );
}
