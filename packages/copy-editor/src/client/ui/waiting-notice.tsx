import type { ApiClient } from '../api.ts';
import { useStatus } from '../hooks.ts';
import type { CopyEditorStrings } from '../strings.ts';
import { CloseButton } from './chrome.tsx';
import { controlName, safeUrl } from './logic.ts';

/** After a submit: polls the branch and says waiting, opened (with the link), failed or timed out. */
export function WaitingNotice(props: {
  strings: CopyEditorStrings;
  client: ApiClient;
  branch: string;
  onClose: () => void;
}) {
  const { strings } = props;
  const poll = useStatus(props.client, props.branch);
  const status = poll?.phase === 'status' ? poll.status : null;
  let body;
  if (status?.state === 'pr') {
    const href = safeUrl(status.prUrl);
    body = (
      <div role="status">
        {href ? (
          <a href={href} target="_blank" rel="noreferrer">
            {strings.opened}
          </a>
        ) : (
          strings.opened
        )}
      </div>
    );
  } else if (
    poll?.phase === 'error' ||
    status?.state === 'failed' ||
    status?.state === 'error'
  ) {
    body = <div role="alert">{strings.failed}</div>;
  } else if (poll?.phase === 'timeout') {
    body = <div role="alert">{strings.timeout}</div>;
  } else {
    body = (
      <div role="status">
        <span className="ce-spin" aria-hidden="true" />
        {strings.waiting}
      </div>
    );
  }
  return (
    <div className="ce-notice" data-copy-editor-notice="">
      {body}
      <CloseButton
        label={controlName(strings, 'close')}
        onClick={props.onClose}
      />
    </div>
  );
}
