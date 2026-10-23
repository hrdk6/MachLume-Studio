import type { PhasePrediction } from "../../model/types";
import { bytes, dur, flops, sig } from "../format";
import type { Segment } from "./StackedBar";

export function segmentsOf(p: PhasePrediction, overheadLabel = "Launch + sync overhead"): Segment[] {
  return [
    ...p.ops.map((o) => ({ label: o.label, value: o.timeS, kind: o.bound })),
    { label: overheadLabel, value: p.overheadS, kind: "overhead" as const },
  ];
}

/**
 * Per-op time, bound, intensity, FLOPs and bytes: the text alternative to the charts.
 * Time and bound come first so they stay visible on a phone while the rest scrolls sideways.
 */
export function OpTable(props: { phase: PhasePrediction; caption: string }) {
  const { phase } = props;
  return (
    <div class="table-wrap">
      <table>
        <caption>{props.caption}</caption>
        <thead>
          <tr>
            <th scope="col">Operation</th>
            <th scope="col">Time</th>
            <th scope="col">Bound</th>
            <th scope="col">FLOP/B</th>
            <th scope="col">FLOPs</th>
            <th scope="col">Bytes</th>
          </tr>
        </thead>
        <tbody>
          {phase.ops.map((o) => (
            <tr>
              <th scope="row" style={{ fontWeight: 500 }}>
                {o.label}
              </th>
              <td>{dur(o.timeS)}</td>
              <td>
                <span class={`tag ${o.bound === "memory" ? "mem" : "comp"}`}>{o.bound}</span>
              </td>
              <td>{sig(o.intensity, 2)}</td>
              <td>{flops(o.flops)}</td>
              <td>{bytes(o.bytes)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row" style={{ fontWeight: 500 }}>
              Launch + sync overhead
              <div class="small faint">{phase.dispatches} dispatches + round trip</div>
            </th>
            <td>{dur(phase.overheadS)}</td>
            <td colSpan={4} class="faint">
              not on the roofline
            </td>
          </tr>
          <tr>
            <th scope="row">Total</th>
            <td>
              <b>{dur(phase.totalS)}</b>
            </td>
            <td />
            <td>{sig(phase.flops / phase.bytes, 2)}</td>
            <td>{flops(phase.flops)}</td>
            <td>{bytes(phase.bytes)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
