'use client';

interface ProvinceData {
  name: string;
  sentiment: number;
}

interface SAMapProps {
  provinces?: ProvinceData[];
}

// Simplified SVG paths for SA provinces
const PROVINCE_PATHS: Record<string, string> = {
  'Western Cape': 'M120,340 L170,310 L210,320 L220,360 L180,380 L130,370 Z',
  'Eastern Cape': 'M220,300 L300,280 L330,310 L310,350 L250,360 L220,340 Z',
  'Northern Cape': 'M80,200 L170,180 L200,240 L170,310 L120,340 L60,300 Z',
  'KwaZulu-Natal': 'M300,250 L350,230 L370,270 L340,310 L300,300 Z',
  'Free State': 'M200,220 L280,210 L300,250 L280,290 L220,300 L200,260 Z',
  'North West': 'M160,170 L220,160 L240,200 L200,220 L170,210 Z',
  'Gauteng': 'M230,180 L260,175 L270,200 L250,210 L235,200 Z',
  'Limpopo': 'M220,100 L310,90 L330,140 L280,170 L230,160 Z',
  'Mpumalanga': 'M270,150 L340,140 L350,190 L310,210 L280,190 Z',
};

function getFillColor(sentiment: number): string {
  if (sentiment > 0.8) return 'var(--accent)';
  if (sentiment > 0) return 'var(--accent-dim)';
  return 'var(--negative)';
}

function getFillOpacity(sentiment: number): number {
  if (sentiment > 0.8) return 0.7;
  if (sentiment > 0) return 0.4;
  return 0.5;
}

export function SAMap({ provinces = [] }: SAMapProps) {
  const sentimentMap = new Map(provinces.map((p) => [p.name, p.sentiment]));

  return (
    <div className="relative">
      <svg viewBox="40 70 360 330" className="w-full max-w-lg mx-auto" style={{ filter: 'drop-shadow(0 0 8px rgba(45,127,249,0.1))' }}>
        {Object.entries(PROVINCE_PATHS).map(([name, path]) => {
          const sentiment = sentimentMap.get(name) ?? 0.5;
          return (
            <g key={name}>
              <path
                d={path}
                fill={getFillColor(sentiment)}
                fillOpacity={getFillOpacity(sentiment)}
                stroke="var(--border-bright)"
                strokeWidth={1}
                className="transition-all duration-300 hover:brightness-125 cursor-pointer"
              />
            </g>
          );
        })}
      </svg>

      {/* Legend */}
      <div className="flex items-center gap-4 justify-center mt-4 text-xs text-[var(--text-secondary)]">
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: 'var(--accent)', opacity: 0.7 }} />
          <span>HIGH INTENSITY</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: 'var(--accent-dim)', opacity: 0.4 }} />
          <span>MODERATE</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: 'var(--negative)', opacity: 0.5 }} />
          <span>CRITICAL ZONE</span>
        </div>
      </div>
    </div>
  );
}
