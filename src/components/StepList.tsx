export type StepStatus = 'idle' | 'running' | 'done' | 'error';

export interface StepState {
  id: string;
  label: string;
  status: StepStatus;
  detail?: string;
}

export function StepList({ steps }: { steps: StepState[] }) {
  return (
    <div className="steps">
      {steps.map((step) => (
        <div className={`step ${step.status}`} key={step.id}>
          <div className="step-icon">
            {step.status === 'running' ? (
              <span className="spinner small" />
            ) : step.status === 'done' ? (
              '✓'
            ) : step.status === 'error' ? (
              '!'
            ) : (
              '•'
            )}
          </div>
          <div>
            <div className="step-label">{step.label}</div>
            {step.detail ? <div className="step-detail">{step.detail}</div> : null}
          </div>
        </div>
      ))}
    </div>
  );
}
