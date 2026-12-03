import { ModelNotFoundError } from '@cert-it/data';
import type { JobContext } from '@cert-it/jobs';
import { Result } from 'better-result';
import type { Course } from '../../course/Course';
import type { Job } from '../../job/Job';
import type { JobTypeEnum } from '@cert-it/shared';
import { listMissingRequired } from '../../field/CourseField';
import type { Participant } from '../../participant/Participant';
import type { TemplateVersionId } from '../../template/TemplateVersion';
import type { CertificateCode } from '../code/CertificateCode';
import { CertificateCodeGenerator } from '../code/CertificateCodeGenerator';
import type { CertificateRenderer } from '../render/CertificateRenderer';
import {
  AbstractCertificateJobHandler,
  type CertificateJobHandlerOptions,
} from './AbstractCertificateJobHandler';
import type { CertificateJobOutput } from './CertificateJobOutput';
import { NoTemplateError } from './errors/NoTemplateError';
import type { SkippedParticipant } from './SkippedParticipant';

type IssueJob = Job & { readonly type: typeof JobTypeEnum.Issue };

type IssueJobHandlerOptions = CertificateJobHandlerOptions & {
  codes: CertificateCodeGenerator;
};

/** Issues certificates to participants that don't have one, with the course's latest template version. Safe to run again: participants with a certificate are skipped. */
export class IssueJobHandler extends AbstractCertificateJobHandler<
  IssueJob,
  ModelNotFoundError | NoTemplateError
> {
  // codes have 50 random bits, so a few tries always find a free one
  protected static readonly MaxCodeAttempts = 5;
  // only another process issuing at the same moment can take a picked index
  protected static readonly MaxStatusIndexAttempts = 3;

  protected readonly codes: CertificateCodeGenerator;

  constructor(options: IssueJobHandlerOptions) {
    super(options);
    this.codes = options.codes;
  }

  public static create(
    options: CertificateJobHandlerOptions & {
      injections?: Partial<Pick<IssueJobHandlerOptions, 'codes'>>;
    },
  ): IssueJobHandler {
    const { injections, ...shared } = options;

    return new IssueJobHandler({
      ...shared,
      codes: injections?.codes ?? CertificateCodeGenerator.create(),
    });
  }

  public override async run(
    job: IssueJob,
    context: JobContext,
  ): Promise<
    Result<CertificateJobOutput, ModelNotFoundError | NoTemplateError>
  > {
    const {
      courses,
      templateVersions,
      participants,
      certificates,
      courseFields,
    } = this.database.getRepositories();
    const course = courses.findById(job.courseId);
    if (!course) {
      return Result.err(
        new ModelNotFoundError({ model: 'Course', id: job.courseId }),
      );
    }

    const version = templateVersions.findLatest(course.id);
    if (!version)
      return Result.err(new NoTemplateError({ courseId: course.id }));

    const renderer = await this.loadRenderer(version);
    const fields = courseFields.listByCourse(course.id);
    const { participantIds, issueDate } = job.payload;
    const skipped: SkippedParticipant[] = [];
    let rendered = 0;
    context.setProgress(0, participantIds.length);

    for (const [index, id] of participantIds.entries()) {
      const participant = participants.findById(id);
      // deleted, moved or already issued, such as on a retry
      if (
        participant?.courseId === course.id
        && !certificates.findByParticipant(id)
      ) {
        const missingFields = listMissingRequired(
          fields,
          participant.fieldValues,
        );
        const skip =
          missingFields.length > 0
            ? {
                participantId: participant.id,
                name: participant.name,
                missing: [],
                missingFields: missingFields.map((field) => field.label),
              }
            : await this.issue(renderer, course, version.id, {
                participant,
                issueDate,
              });
        if (skip) skipped.push(skip);
        else rendered += 1;
      }

      context.setProgress(index + 1);
    }

    return Result.ok({ rendered, skipped });
  }

  // the file goes first, so a crash leaves an unused file rather than a certificate without one
  protected async issue(
    renderer: CertificateRenderer,
    course: Course,
    templateVersionId: TemplateVersionId,
    data: { participant: Participant; issueDate: string },
  ): Promise<SkippedParticipant | null> {
    const { certificates } = this.database.getRepositories();
    const code = this.createUnusedCode();

    for (let i = 0; i < IssueJobHandler.MaxStatusIndexAttempts; i += 1) {
      // the credential points at the index, so it's picked before rendering
      const statusIndex = certificates.findFreeStatusIndex();
      const skip = await this.renderAndStore(renderer, course, {
        ...data,
        code,
        statusIndex,
      });
      if (skip) return skip;

      const created = certificates.create({
        code,
        courseId: course.id,
        participantId: data.participant.id,
        templateVersionId,
        issueDate: data.issueDate,
        statusIndex,
      });
      if (created.isOk()) return null;
      // another process took the index while rendering
      if (created.error.isOn('statusIndex')) continue;

      await this.dataDirectory.deleteFile(
        this.dataDirectory.getCertificatePath(course.id, code),
      );
      throw created.error;
    }

    await this.dataDirectory.deleteFile(
      this.dataDirectory.getCertificatePath(course.id, code),
    );
    throw new Error(
      `No free status index after ${IssueJobHandler.MaxStatusIndexAttempts} renders.`,
    );
  }

  protected createUnusedCode(): CertificateCode {
    const { certificates } = this.database.getRepositories();

    for (let i = 0; i < IssueJobHandler.MaxCodeAttempts; i += 1) {
      const code = this.codes.generate();
      if (!certificates.findByCode(code)) return code;
    }

    throw new Error(
      `No unused certificate code after ${IssueJobHandler.MaxCodeAttempts} tries.`,
    );
  }
}
