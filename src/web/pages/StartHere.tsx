import { useWorkspace } from '../session';

/** The demo walkthrough, shown on the landing page and on "Start here". */
export function WhatToTry() {
  return (
    <div className="card stack">
      <h2>What to try</h2>
      <ol className="steps-list">
        <li>
          <strong>Try demo.</strong> You start as the builder.
        </li>
        <li>
          <strong>Send a preset.</strong> In the test console, start a conversation and send “Faulty
          headphones”.
        </li>
        <li>
          <strong>Approve as the approver.</strong> The ₹7,499 refund waits for a different user; switch to
          Demo Approver and decide it.
        </li>
        <li>
          <strong>Inspect the trace.</strong> Each step shows the model’s decision, the tool result, the
          policy check and the approval, with recorded times.
        </li>
        <li>
          <strong>Try fault injection.</strong> Make the next refund call fail and watch the retry.
        </li>
        <li>
          <strong>Compile an agent.</strong> Describe one in English and review the spec it produces.
        </li>
      </ol>
    </div>
  );
}

/** "Start here": what the app does and the walkthrough, for someone already signed in. */
export function StartHere() {
  const ws = useWorkspace();
  return (
    <section className="stack narrow-wide">
      <h1>Start here</h1>
      <p className="lede">
        AgentCompiler compiles a plain-English description into a validated, versioned agent spec, runs it
        under policy the backend enforces, and records every model decision, tool call, approval and refund.
      </p>
      {ws?.kind === 'demo' && (
        <p className="muted">
          This is your private demo workspace. Switch users with “Demo · acting as” in the header.
        </p>
      )}
      <WhatToTry />
    </section>
  );
}
