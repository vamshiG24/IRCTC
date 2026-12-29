// Draws the illustration for a city.
export default function DestinationArt({ city = 'jaipur' }) {
  const colors = {
    jaipur: ['#f1d2b5', '#d98e6e', '#a65444'],
    mumbai: ['#b9d4d3', '#91a9a4', '#527d76'],
    agra: ['#d2debc', '#f7edcf', '#b4b88a'],
    bengaluru: ['#c7d1b2', '#83a182', '#426d58'],
  };

  const [sky, building, dark] = colors[city] || colors.jaipur;
  return (
    <svg viewBox="0 0 400 255" aria-hidden="true" className={`destination-art art-${city}`}>
      <defs>
        <linearGradient id={`sky-${city}`} x2="0" y2="1">
          <stop stopColor={sky} />
          <stop offset="1" stopColor="#faf2de" />
        </linearGradient>
      </defs>
      <rect width="400" height="255" fill={`url(#sky-${city})`} />
      <circle cx="315" cy="61" r="29" fill="#fff8e1" opacity=".9" />
      <ellipse cx="205" cy="221" rx="150" ry="18" fill={dark} opacity=".13" />
      <path
        d="M36 208L205 139l163 70-163 46Z"
        fill={city === 'bengaluru' ? '#9db48c' : '#d8c9a5'}
      />
      {city === 'jaipur' && (
        <g>
          <path d="M101 206V102l91-31 103 42v94l-103 30Z" fill={dark} />
          <path d="M101 102l91 34 103-23-103-42Z" fill="#eeb592" />
          <path d="M101 102v104l91 31V136Z" fill={building} />
          {[118, 146, 173].map((x, i) => (
            <g key={x}>
              {[0, 1, 2].map((y) => (
                <path key={y} d={`M${x} ${126 + i * 10 + y * 24}v-7q6-12 12 0v11Z`} fill={dark} />
              ))}
            </g>
          ))}
          {[208, 237, 267].map((x, i) => (
            <g key={x}>
              {[0, 1, 2].map((y) => (
                <path key={y} d={`M${x} ${147 - i * 4 + y * 22}v-8q7-12 14 0v7Z`} fill="#f3c7a1" />
              ))}
            </g>
          ))}
          {[116, 147, 178].map((x, i) => (
            <g key={x}>
              <path d={`M${x - 7} ${96 + i * 11}v-16l10-9 10 16v16Z`} fill={building} />
              <path d={`M${x - 7} ${80 + i * 11}l10-10 10 17Z`} fill="#a45f4c" />
            </g>
          ))}
        </g>
      )}
      {city === 'agra' && (
        <g>
          <path d="M128 205v-57l76-23 79 32v50l-79 26Z" fill="#ded6b2" />
          <path d="M128 148l76 27 79-18-79-32Z" fill="#fff9e5" />
          <path d="M162 159v-37q39-45 78 0v59Z" fill={building} />
          <path d="M166 122q-6-29 35-52 42 30 36 52Z" fill="#fff7de" />
          <path d="M201 72V53" stroke={dark} strokeWidth="3" />
          {[112, 285].map((x) => (
            <g key={x}>
              <path d={`M${x} 211V102h13v113Z`} fill="#efe7ca" />
              <ellipse cx={x + 6} cy="100" rx="11" ry="7" fill="#fff9e8" />
              <path d={`M${x - 3} 94l9-16 10 16Z`} fill="#e1d7b2" />
            </g>
          ))}
          <path d="M185 195v-27q15-21 29 0v28Z" fill="#8d987f" />
          <path d="M185 232l-32 23h83l-23-24Z" fill="#8db5aa" />
        </g>
      )}
      {city === 'mumbai' && (
        <g>
          <path d="M130 215V125l72-25 78 29v90l-78 22Z" fill={building} />
          <path d="M202 100v141l78-22v-90Z" fill={dark} opacity=".55" />
          <path d="M160 224v-57q20-32 42 0v65Z" fill="#486d67" />
          <path d="M206 232v-65q22-26 42 0v54Z" fill="#344f4d" />
          <path d="M118 126l85-34 88 35-13 13-75-29-75 29Z" fill="#c5c6aa" />
          {[129, 263].map((x) => (
            <g key={x}>
              <path d={`M${x} 217V102h15v120Z`} fill="#a0b3a2" />
              <path d={`M${x - 4} 104l12-26 12 26Z`} fill="#d5d3b0" />
            </g>
          ))}
          <path d="M37 226q48-20 80 0t90 5 90-4 90 0v28H37Z" fill="#79a8ab" opacity=".8" />
        </g>
      )}
      {city === 'bengaluru' && (
        <g>
          <path d="M126 212V132l74-28 85 32v78l-85 25Z" fill="#ebdfb7" />
          <path d="M200 104v135l85-25v-78Z" fill="#d6c79f" />
          {[136, 168, 205, 238, 268].map((x, i) => (
            <g key={x}>
              <path d={`M${x} ${220 - Math.abs(i - 2) * 4}v-78h10v78Z`} fill="#c2b487" />
              <path d={`M${x - 6} ${143}v-31l12-20 12 20v31Z`} fill="#f2e7c5" />
              <path d={`M${x - 5} 112l12-26 13 26Z`} fill="#bcb18b" />
            </g>
          ))}
          <path d="M188 139V91q14-22 28 0v48Z" fill="#e9dcaf" />
          <path d="M184 92q18-34 37 0Z" fill="#a9ad83" />
          {[74, 316, 339].map((x, i) => (
            <g key={x}>
              <path d={`M${x} 226v-51`} stroke="#6e7954" strokeWidth="6" />
              <circle cx={x} cy={158 + i * 8} r={24 - i * 3} fill={dark} />
            </g>
          ))}
        </g>
      )}
      <path
        d="M22 105q16-12 31 0m17-23q12-9 23 0"
        fill="none"
        stroke={dark}
        opacity=".5"
        strokeWidth="2"
      />
    </svg>
  );
}
