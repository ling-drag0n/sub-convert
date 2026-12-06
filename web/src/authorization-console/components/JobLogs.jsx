import React, { useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { consoleJson } from "../../api/console-client.mjs";

export function JobLogs({ jobId }) {
  const [logs, setLogs] = useState("正在读取日志...");

  useEffect(() => {
    const controller = new AbortController();
    let stopped = false;
    let timer;
    let requestSequence = 0;
    const load = async () => {
      const sequence = ++requestSequence;
      try {
        const data = await consoleJson(`/api/jobs/${jobId}/logs`, { signal: controller.signal });
        if (!stopped && !controller.signal.aborted && sequence === requestSequence) {
          setLogs(data.logs || "暂无日志");
        }
      } catch (error) {
        if (!stopped && !controller.signal.aborted && sequence === requestSequence) {
          setLogs(`日志读取失败：${error.message}`);
        }
      } finally {
        if (!stopped && !controller.signal.aborted) {
          timer = globalThis.setTimeout(load, 1_200);
        }
      }
    };
    void load();
    return () => {
      stopped = true;
      controller.abort();
      globalThis.clearTimeout(timer);
      requestSequence += 1;
    };
  }, [jobId]);

  return (
    <div className="log-panel">
      <div className="log-title"><FileText size={15} />协议日志</div>
      <pre>{logs}</pre>
    </div>
  );
}
