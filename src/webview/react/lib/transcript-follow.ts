/** Whether the transcript is showing its newest line. Read once, when a turn ends, to decide
 *  whether its work may fold away; it is not render state, so it is not in the store. */
export const transcriptFollow = { current: true };
