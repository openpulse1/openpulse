'use client';

interface PartyData {
  name: string;
  sentiment: number;
}

interface SAMapProps {
  parties?: PartyData[];
}

const PROVINCE_PATHS: Record<string, string> = {
  'Western Cape': 'M 80 340 L 130 310 L 170 330 L 160 370 L 120 380 L 80 370 Z',
  'Eastern Cape': 'M 170 330 L 250 300 L 310 320 L 300 370 L 240 380 L 160 370 Z',
  'Northern Cape': 'M 30 220 L 130 180 L 200 220 L 170 330 L 130 310 L 80 340 L 30 300 Z',
  'Free State': 'M 200 220 L 280 200 L 310 260 L 250 300 L 170 330 Z',
  'KwaZulu-Natal': 'M 310 260 L 350 230 L 370 280 L 340 330 L 310 320 L 250 300 Z',
  'Gauteng': 'M 240 190 L 280 180 L 290 210 L 260 220 Z',
  'Mpumalanga': 'M 290 180 L 340 160 L 350 230 L 310 260 L 280 200 Z',
  'Limpopo': 'M 220 120 L 300 100 L 340 160 L 290 180 L 240 190 L 220 160 Z',
  'North West': 'M 130 180 L 220 160 L 240 190 L 200 220 L 170 230 Z',
};

// Map each province to the dominant party (2024 election results)
const PROVINCE_PARTY_MAP: Record<string, string> = {
  'Western Cape': 'DA',
  'Eastern Cape': 'ANC',
  'Northern Cape': 'ANC',
  'KwaZulu-Natal': 'MK Party',
  'Free State': 'ANC',
  'Gauteng': 'ANC',
  'Limpopo': 'ANC',
  'Mpumalanga': 'ANC',
  'North West': 'ANC',
};

function sentimentFill(sentiment?: number): string {
  if (sentiment === undefined) return 'var(--border)';
  if (sentiment > 0) return 'var(--positive)';
  if (sentiment < 0) return 'var(--negative)';
  return 'var(--ink-muted)';
}

export function SAMap({ parties = [] }: SAMapProps) {
  const partyMap = new Map(parties.map((p) => [p.name, p.sentiment]));

  function getProvinceSentiment(provinceName: string): number | undefined {
    const partyName = PROVINCE_PARTY_MAP[provinceName];
    if (!partyName) return undefined;
    return partyMap.get(partyName);
  }

  return (
    <div>
      <svg viewBox="0 80 420 320" className="w-full" style={{ maxWidth: 420 }}>
        {Object.entries(PROVINCE_PATHS).map(([name, path]) => {
          const sentiment = getProvinceSentiment(name);
          const party = PROVINCE_PARTY_MAP[name];
          return (
            <g key={name}>
              <path
                d={path}
                fill={sentimentFill(sentiment)}
                fillOpacity={0.25}
                stroke="var(--border-strong)"
                strokeWidth={1}
              />
              <title>{name}{party ? ` (${party})` : ''}{sentiment !== undefined ? `: ${sentiment > 0 ? '+' : ''}${sentiment.toFixed(2)}` : ''}</title>
            </g>
          );
        })}
      </svg>
      <div className="flex items-center gap-4 mt-3 justify-center">
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3" style={{ background: 'var(--positive)', opacity: 0.25 }} />
          <span className="label-caps text-[0.5625rem]">POSITIVE</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3" style={{ background: 'var(--negative)', opacity: 0.25 }} />
          <span className="label-caps text-[0.5625rem]">NEGATIVE</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3" style={{ background: 'var(--border)' }} />
          <span className="label-caps text-[0.5625rem]">NO DATA</span>
        </div>
      </div>
    </div>
  );
}
