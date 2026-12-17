import { app } from '@azure/functions';
import { admissionRun } from '../admission-run';
import { scheduledAdmission } from '../discovery/admission';

const enabled = process.env.ENTITY_REVIEW_ADMISSION_ENABLED === 'true';
if (enabled) {
  app.timer('entityReviewAdmission', {
    schedule: '0 10,25,40,55 * * * *', runOnStartup: false, useMonitor: true,
    handler: async (_timer, context) => {
      const result = await admissionRun(enabled, () => scheduledAdmission(process.env));
      if (result.outcome === 'failed') {
        context.error(JSON.stringify(result));
        throw Error('M4_ADMISSION_FAILED');
      }
      context.log(JSON.stringify(result));
    },
  });
}
