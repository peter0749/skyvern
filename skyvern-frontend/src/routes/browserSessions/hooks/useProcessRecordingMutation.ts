import { useParams } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";

import { getClient } from "@/api/AxiosClient";
import { toast } from "@/components/ui/use-toast";
import { useCredentialGetter } from "@/hooks/useCredentialGetter";
import { useRecordingStore } from "@/store/useRecordingStore";
import {
  type WorkflowBlock,
  type WorkflowParameter,
} from "@/routes/workflows/types/workflowTypes";
import {
  captureRecordBrowser,
  markRecordBrowserProcessed,
} from "@/util/recordBrowserTelemetry";

const FAIL_QUIET_NO_EVENTS = "FAIL-QUIET:NO-EVENTS" as const;

type ProcessRecordingVariables = {
  browserSessionId: string | null;
  workflowPermanentId?: string;
  eventCount: number;
  compressedChunks: string[];
  secondsRecording: number;
};

const useProcessRecordingMutation = ({
  onSuccess,
}: {
  onSuccess?: (args: {
    blocks: Array<WorkflowBlock>;
    parameters: Array<WorkflowParameter>;
  }) => void;
}) => {
  const credentialGetter = useCredentialGetter();
  const recordingStore = useRecordingStore();
  const { workflowPermanentId: routeWorkflowPermanentId } = useParams();
  const mutationStartedAtRef = useRef<number | null>(null);

  const processRecordingMutation = useMutation({
    // Callers must snapshot ALL of these into mutate(variables) themselves,
    // captured *before* any side effect that could tear down the live
    // browser stream — most importantly recordingStore.setIsRecording(false),
    // which flips StreamPresenter from the VNC-backed BrowserStream to
    // BrowserSessionStream. BrowserStream's unmount cleanup unconditionally
    // calls recordingStore.reset(), wiping pendingEvents/compressedChunks —
    // observed emptying a real 166-event recording to 0 between the stop
    // click and this mutationFn running. Reading browserSessionId,
    // eventCount, or compressedChunks from a hook-level prop/closure/ref/live
    // store lookup here is not safe: they can all be reset by that same
    // unmount before this async body executes. mutate(variables) sidesteps
    // this entirely — the variables (including the already-flushed
    // compressedChunks) are fixed at the call site, not re-read later.
    mutationFn: async (variables: ProcessRecordingVariables) => {
      const {
        browserSessionId: effectiveBrowserSessionId,
        eventCount,
        compressedChunks,
        secondsRecording,
      } = variables;
      const effectiveWorkflowPermanentId =
        variables.workflowPermanentId ?? routeWorkflowPermanentId;

      if (!effectiveBrowserSessionId) {
        throw new Error(
          "Cannot process recording without a valid browser session ID.",
        );
      }

      if (!effectiveWorkflowPermanentId) {
        throw new Error(
          "Cannot process recording without a valid agent permanent ID.",
        );
      }

      mutationStartedAtRef.current = Date.now();

      if (eventCount === 0) {
        captureRecordBrowser("record_browser.empty_blocked", {
          seconds_recording: secondsRecording,
        });
        throw new Error(FAIL_QUIET_NO_EVENTS);
      }

      captureRecordBrowser("record_browser.process_attempted", {
        event_count: eventCount,
        compressed_chunk_count: compressedChunks.length,
      });

      const client = await getClient(credentialGetter, "sans-api-v1");
      return client
        .post<
          { compressed_chunks: string[] },
          {
            data: {
              blocks: Array<WorkflowBlock>;
              parameters: Array<WorkflowParameter>;
            };
          }
        >(`/browser_sessions/${effectiveBrowserSessionId}/process_recording`, {
          compressed_chunks: compressedChunks,
          workflow_permanent_id: effectiveWorkflowPermanentId,
        })
        .then((response) => ({
          blocks: response.data.blocks,
          parameters: response.data.parameters,
        }));
    },
    onSuccess: ({ blocks, parameters }) => {
      const latencyMs =
        mutationStartedAtRef.current !== null
          ? Date.now() - mutationStartedAtRef.current
          : 0;
      mutationStartedAtRef.current = null;

      markRecordBrowserProcessed(blocks?.length ?? 0);

      captureRecordBrowser("record_browser.processed", {
        block_count: blocks?.length ?? 0,
        parameter_count: parameters?.length ?? 0,
        latency_ms: latencyMs,
      });

      recordingStore.clear();

      if (blocks && blocks.length > 0) {
        toast({
          variant: "success",
          title: "Recording Processed",
          description: "The recording has been successfully processed.",
        });

        onSuccess?.({ blocks, parameters: parameters });

        return;
      }

      toast({
        variant: "warning",
        title: "Recording Processed (No Blocks)",
        description: "No blocks could be created from the recording.",
      });
    },
    onError: (error) => {
      const latencyMs =
        mutationStartedAtRef.current !== null
          ? Date.now() - mutationStartedAtRef.current
          : 0;
      mutationStartedAtRef.current = null;

      if (error instanceof Error && error.message === FAIL_QUIET_NO_EVENTS) {
        recordingStore.reset();
        toast({
          variant: "warning",
          title: "Nothing was recorded",
          description:
            "Interact with the live browser (clicks, typing, navigation), then stop recording again to generate blocks.",
        });
        return;
      }

      captureRecordBrowser("record_browser.processing_failed", {
        error_message: error instanceof Error ? error.message : String(error),
        latency_ms: latencyMs,
      });

      toast({
        variant: "destructive",
        title: "Error Processing Recording",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });

  return processRecordingMutation;
};

export { useProcessRecordingMutation };
