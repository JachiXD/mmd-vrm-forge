export function SupportGrid({ supported, lost }: { supported: string[]; lost: string[] }) {
  return (
    <div className="io-grid">
      <div className="io-box ok">
        <h4>✓ Supported</h4>
        <ul>
          {supported.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      <div className="io-box warn">
        <h4>⚠ May be lost</h4>
        <ul>
          {lost.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
