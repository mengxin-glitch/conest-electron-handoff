export function homeFigure(key) {
  const decorations = {
    mom: '<circle cx="37" cy="23" r="14" fill="#374e43"/><path d="M27 53q-7-34 24-34t22 39l-12-23q-14 13-32 9z" fill="#374e43"/>',
    dragon:
      '<path d="M23 85V43q0-29 28-27t27 29v43l-13-15-12 13-12-13z" fill="#d9a9b3"/><path d="M28 28Q13 17 22 4l16 18m30 6Q83 17 75 4L58 22" fill="#b9b0ce" stroke="#847498" stroke-width="2"/>',
    fish: '<path d="M19 57V44q0-34 31-34t31 34v13L69 38q-17 7-38 0z" fill="#789eae"/><path d="m61 17 10-7 7 12-10 3z" fill="#d5e8ea"/>',
  };
  const figure = document.createElement('span');
  figure.className = 'home-figure';
  figure.setAttribute('aria-hidden', 'true');
  figure.innerHTML = `<svg viewBox="0 0 100 130" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="50" cy="121" rx="32" ry="5" fill="#5b4632" opacity=".13"/>
    ${decorations[key] || decorations.mom}
    <path d="M28 82q22-12 44 0l9 32H19z" fill="currentColor"/>
    <path d="M39 72h22l-1 12-10 11-10-11z" fill="#fff4e5"/>
    <ellipse cx="50" cy="49" rx="23" ry="27" fill="#f4d9bb"/>
    <path d="M28 40q2-25 23-23 23 0 23 25-12-6-19-16-8 13-27 14" fill="${key === 'mom' ? '#374e43' : key === 'dragon' ? '#d9a9b3' : '#617f99'}"/>
    <path d="M39 49v4m22-4v4" stroke="#4c4a45" stroke-width="3" stroke-linecap="round"/>
    <path d="M45 62q5 4 10 0" fill="none" stroke="#a67767" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="32" cy="59" rx="5" ry="3" fill="#e9b1a2" opacity=".55"/><ellipse cx="68" cy="59" rx="5" ry="3" fill="#e9b1a2" opacity=".55"/>
    <path d="m30 86-6 19 19 3m27-22 6 19-19 3" fill="none" stroke="#f4d9bb" stroke-width="10" stroke-linecap="round"/>
    <path d="M34 113v8m32-8v8" stroke="#6a635b" stroke-width="9" stroke-linecap="round"/>
  </svg>`;
  return figure;
}
