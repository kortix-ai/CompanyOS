import { useId, type SVGProps } from 'react';

/**
 * Each app's own logo in its own colors, for the 1em mark before a link. Drawn
 * here, so the package needs no host asset. The color is the brand's, so these
 * are the only literals: a theme never changes them.
 */
type MarkProps = SVGProps<SVGSVGElement>;

export function LinearMark(props: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" fill="#5E6AD2" {...props}>
      <path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z" />
    </svg>
  );
}

export function FigmaMark(props: MarkProps) {
  return (
    <svg viewBox="-9.5 0 57 57" {...props}>
      <path fill="#1ABCFE" d="M19 28.5a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0z" />
      <path fill="#0ACF83" d="M0 47.5A9.5 9.5 0 0 1 9.5 38H19v9.5a9.5 9.5 0 1 1-19 0z" />
      <path fill="#FF7262" d="M19 0v19h9.5a9.5 9.5 0 1 0 0-19H19z" />
      <path fill="#F24E1E" d="M0 9.5A9.5 9.5 0 0 0 9.5 19H19V0H9.5A9.5 9.5 0 0 0 0 9.5z" />
      <path fill="#A259FF" d="M0 28.5A9.5 9.5 0 0 0 9.5 38H19V19H9.5A9.5 9.5 0 0 0 0 28.5z" />
    </svg>
  );
}

/** Black on its own white page, so it reads on a dark ground too. */
export function NotionMark(props: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" {...props}>
      <path fill="#FFFFFF" d="M1.9 1.3 17.6.2l5.2 3.7v17.7l-1.5 1.3-16.6.9L1.2 19V2.2z" />
      <path fill="#000000" d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z" />
    </svg>
  );
}

export function GoogleDocsMark(props: MarkProps) {
  const id = useId();
  return (
    <svg viewBox="8 8 176 176" {...props}>
      <linearGradient id={id} x1="96" y1="59" x2="55" y2="171" gradientUnits="userSpaceOnUse">
        <stop offset=".33" stopColor="#3186FF" />
        <stop offset="1" stopColor="#A9A8FF" />
      </linearGradient>
      <path fill={`url(#${id})`} d="M130.334 184L61.6 184C52.6565 184 48.1848 184 44.6375 182.596C39.5029 180.563 35.4374 176.497 33.4045 171.362C32 167.815 32 163.343 32 154.4L32 37.6C32 28.6565 32 24.1848 33.4045 20.6375C35.4374 15.5029 39.5029 11.4374 44.6375 9.40447C48.1848 8 52.6565 8 61.6 8L100 8L154.793 62.7933L154.793 62.7934C156.454 64.4543 157.285 65.2848 157.923 66.2239C158.845 67.5811 159.479 69.1131 159.785 70.725C159.997 71.8404 159.997 73.0264 159.995 75.3985C159.96 124.317 159.938 124.799 159.937 154.366C159.937 163.332 159.937 167.816 158.532 171.363C156.499 176.498 152.434 180.562 147.299 182.596C143.752 184 139.279 184 130.334 184Z" />
      <path fill="#76BBFF" d="M154.995 62.995A14.9 14.9 0 0 0 146 60h-33.2A12.8 12.8 0 0 1 100 47.2V8z" />
      <path stroke="#FFFFFF" strokeWidth="12" strokeLinecap="round" d="M70 120h52M70 149h36" />
    </svg>
  );
}

export function GoogleSheetsMark(props: MarkProps) {
  const id = useId();
  return (
    <svg viewBox="8 8 176 176" {...props}>
      <linearGradient id={id} x1="130" y1="100" x2="24" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset=".45" stopColor="#0EBC5F" />
        <stop offset="1" stopColor="#78C9FF" />
      </linearGradient>
      <rect x="8" y="45" width="120" height="102" rx="20" fill="#009954" />
      <rect x="24" y="32" width="160" height="128" rx="20" fill={`url(#${id})`} />
      <path stroke="#FFFFFF" strokeWidth="12" strokeLinecap="round" d="M80 121h84m-20 19V76" />
    </svg>
  );
}

export function GoogleSlidesMark(props: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" fill="#F4B400" {...props}>
      <path fillRule="evenodd" d="M4 0h10l6 6v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2Zm10 1v6h6L14 1ZM6 10v9h10v-9H6Zm1 2h8v5H7v-5Z" />
    </svg>
  );
}

export function GoogleDriveMark(props: MarkProps) {
  const id = useId();
  return (
    <svg viewBox="12 11 168 168" {...props}>
      <clipPath id={`${id}c`}>
        <path d="M63.09 37c14.626-25.333 51.193-25.334 65.819 0l45.033 78c14.626 25.334-3.657 57.001-32.91 57.001H50.967c-29.253 0-47.536-31.667-32.91-57.001Z" />
      </clipPath>
      <linearGradient id={`${id}y`} x1="193.6" x2="103.09" y1="165.6" y2="111.21" gradientUnits="userSpaceOnUse">
        <stop offset=".09" stopColor="#FFE921" />
        <stop offset="1" stopColor="#FEC700" />
      </linearGradient>
      <linearGradient id={`${id}b`} x1="114.4" x2="15.53" y1="181.61" y2="121.8" gradientUnits="userSpaceOnUse">
        <stop offset=".15" stopColor="#A9A8FF" />
        <stop offset=".33" stopColor="#6D97FF" />
        <stop offset=".48" stopColor="#3186FF" />
      </linearGradient>
      <linearGradient id={`${id}g`} x1="128.88" x2="28.7" y1="37.88" y2="84.64" gradientUnits="userSpaceOnUse">
        <stop offset=".55" stopColor="#0EBC5F" />
        <stop offset=".85" stopColor="#78C9FF" />
      </linearGradient>
      <g clipPath={`url(#${id}c)`}>
        <path fill={`url(#${id}y)`} d="M206.905 172.02h-91.888l-19.015-32.934 45.944-79.578Z" />
        <path fill={`url(#${id}b)`} d="M-14.919 172.006 50.04 59.494v.002L31.032 92.422h38.02L115 172.004l-129.918.001Z" />
        <path fill={`url(#${id}g)`} d="M96.007-20.085 141.954 59.5l-19.011 32.928H31.048Z" />
      </g>
    </svg>
  );
}
