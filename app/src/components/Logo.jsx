// Overdose wordmark. The O is split and its top half has slid past the bottom one:
// a position that went over its line.
const O_TOP = 'M4 10.5V9a9 9 0 0 1 9-9h10a9 9 0 0 1 9 9v1.5zM10.5 10.5V9.5a3 3 0 0 1 3-3h9a3 3 0 0 1 3 3v1z';
const O_BOTTOM = 'M0 13.5V15a9 9 0 0 0 9 9h10a9 9 0 0 0 9-9v-1.5zM6.5 13.5v1a3 3 0 0 0 3 3h9a3 3 0 0 0 3-3v-1z';

export function SplitO({ className = 'split-o' }) {
  return (
    <svg className={className} viewBox="0 0 32 24" aria-hidden="true">
      <g fill="currentColor" fillRule="evenodd">
        <path d={O_TOP} />
        <path d={O_BOTTOM} />
      </g>
    </svg>
  );
}

export default function Logo() {
  return (
    <span className="logo" aria-label="Overdose">
      <span className="wordmark" aria-hidden="true">
        <SplitO />
        VERDOSE
      </span>
    </span>
  );
}
