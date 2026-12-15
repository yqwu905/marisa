import type {
  ApprovalDecision,
  ApprovalRequest,
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  SshServer,
} from "@marisa/shared";
import { ApprovalCard } from "./ApprovalCard";
import { AskUserQuestionCard } from "./AskUserQuestionCard";

export interface SessionInputProps {
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  onRespondQuestion: (response: AskUserQuestionResponse) => Promise<void>;
  onRespondApproval: (decision: ApprovalDecision) => Promise<void>;
}

export function SessionInputCards({
  sessionId,
  servers,
  pendingQuestions,
  pendingApprovals,
  onRespondQuestion,
  onRespondApproval,
}: SessionInputProps & { sessionId: string; servers: SshServer[] }) {
  const belongsToSession = (request: ApprovalRequest | AskUserQuestionRequest) =>
    request.sessionId === sessionId || request.rootSessionId === sessionId;
  const serverName = (host: string) =>
    host === "local" ? undefined : servers.find((s) => s.id === host)?.name;

  return (
    <>
      {pendingQuestions.filter(belongsToSession).map((req) => (
        <AskUserQuestionCard
          key={req.id}
          request={req}
          serverName={serverName(req.nodeHost)}
          onRespond={onRespondQuestion}
        />
      ))}
      {pendingApprovals.filter(belongsToSession).map((req) => (
        <ApprovalCard
          key={req.id}
          request={req}
          serverName={serverName(req.nodeHost)}
          onDecide={onRespondApproval}
        />
      ))}
    </>
  );
}
