import React from 'react';

// SAP MINDS AI wordmark, drawn with text/CSS so it stays sharp at any size; the dot over the "i" is a styled element.
export const SapMindsLogo: React.FC<{ subtitle?: string }> = ({ subtitle }) => (
  <div className="flex flex-col items-start leading-none select-none" title={subtitle} aria-label="SAP MINDS AI">
    <div className="flex items-start">
      <span className="font-black text-[#0b1f4d] text-xl md:text-2xl tracking-tight" style={{ fontFamily: "'Arial Black', 'Helvetica Neue', Arial, sans-serif" }}>
        SAP M
        <span className="relative inline-block">
          ı
          <span className="absolute left-1/2 -translate-x-1/2 rounded-full bg-[#1a73e8]" style={{ top: '-0.02em', width: '0.26em', height: '0.26em' }} />
        </span>
        NDS
      </span>
      <span className="ml-0.5 mt-0.5 bg-[#1a73e8] text-white text-[8px] md:text-[9px] font-black rounded-[4px] px-1 py-[1px] leading-none">AI</span>
    </div>
    <div className="flex items-center gap-1 mt-1">
      <span className="h-[1.5px] w-3 md:w-4 bg-[#1a73e8]" />
      <span className="text-[6px] md:text-[7px] font-black tracking-[0.1em] text-[#1f2937] whitespace-nowrap">
        INTELLIGENT <span className="text-[#1a73e8]">ERP.</span> SMARTER ENTERPRISE.
      </span>
      <span className="h-[1.5px] w-3 md:w-4 bg-[#1a73e8]" />
    </div>
  </div>
);
