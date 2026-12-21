import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { Readable } from 'node:stream';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { RequestUploadUrlsDto } from './dto/request-upload-urls.dto';
import { VideosService } from './videos.service';

const ERROR_SCHEMA = { $ref: getSchemaPath(ApiErrorEnvelope) };

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  private readonly logger = new Logger(VideosController.name);

  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Create a video draft and start a multipart upload',
    description:
      'Pre-registers a video as a draft owned by the authenticated user channel, generates a unique public URL id and initiates an S3 multipart upload. Supports files up to 10GB uploaded directly to object storage via presigned part URLs.',
  })
  @ApiResponse({
    status: 201,
    description: 'Video draft created and multipart upload initiated',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string', example: 'aB3dE5fG7hI9' },
        title: { type: 'string' },
        status: { type: 'string', example: 'draft' },
        url: { type: 'string', example: '/videos/aB3dE5fG7hI9' },
        upload: {
          type: 'object',
          properties: {
            upload_id: { type: 'string' },
            part_size_bytes: { type: 'integer' },
            total_parts: { type: 'integer' },
            expires_in_seconds: { type: 'integer' },
          },
        },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed or invalid video mime type',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Channel not found for authenticated user',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 413,
    description: 'Video exceeds the maximum allowed size',
    schema: ERROR_SCHEMA,
  })
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateVideoDto) {
    return this.videosService.createDraft(user.sub, dto);
  }

  @Post(':publicId/upload-urls')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get presigned URLs for upload parts',
    description:
      'Returns presigned S3 UploadPart URLs so the client can upload video parts directly to object storage.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 200,
    description: 'Presigned upload URLs generated',
    schema: {
      properties: {
        public_id: { type: 'string' },
        upload_id: { type: 'string' },
        part_size_bytes: { type: 'integer' },
        urls: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              part_number: { type: 'integer' },
              url: { type: 'string' },
              expires_in_seconds: { type: 'integer' },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed or invalid upload parts',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 403,
    description: 'Video belongs to another channel',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'Video not in draft state or upload not initialized',
    schema: ERROR_SCHEMA,
  })
  requestUploadUrls(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Body() dto: RequestUploadUrlsDto,
  ) {
    return this.videosService.requestUploadUrls(
      user.sub,
      publicId,
      dto.part_numbers,
    );
  }

  @Post(':publicId/complete-upload')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete the multipart upload and enqueue video processing',
    description:
      'Completes the S3 multipart upload with the uploaded part ETags, verifies the stored object, transitions the video to processing and enqueues background processing.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 202,
    description: 'Upload completed and processing enqueued',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string' },
        status: { type: 'string', example: 'processing' },
        url: { type: 'string' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed or invalid upload parts',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 403,
    description: 'Video belongs to another channel',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'Video not in draft state or upload not initialized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 413,
    description: 'Completed object exceeds the maximum allowed size',
    schema: ERROR_SCHEMA,
  })
  completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Body() dto: CompleteUploadDto,
  ) {
    return this.videosService.completeUpload(user.sub, publicId, dto);
  }

  @Get(':publicId/stream')
  @ApiOperation({
    summary: 'Stream a ready video with optional byte range',
    description:
      'Streams the stored video through the API. Supports HTTP Range requests returning 206 Partial Content for seeking without downloading the whole file.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 200,
    description: 'Full video stream',
    content: {
      'video/*': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({
    status: 206,
    description: 'Partial content for the requested byte range',
    content: {
      'video/*': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 416,
    description: 'Requested range not satisfiable',
    schema: ERROR_SCHEMA,
  })
  async stream(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.videosService.getStream(
      user.sub,
      publicId,
      rangeHeader,
    );

    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Content-Type', result.contentType);
    response.setHeader('Content-Length', String(result.contentLength));
    if (result.range && result.contentRange) {
      response.status(HttpStatus.PARTIAL_CONTENT);
      response.setHeader('Content-Range', result.contentRange);
    } else {
      response.status(HttpStatus.OK);
    }

    await this.pipeStream(result.stream, response);
  }

  @Get(':publicId/download')
  @ApiOperation({
    summary: 'Download a ready video as an attachment',
    description:
      'Streams the full stored video with Content-Disposition attachment.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 200,
    description: 'Video file download',
    content: {
      'video/*': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: ERROR_SCHEMA,
  })
  async download(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.videosService.getDownload(user.sub, publicId);

    response.setHeader('Content-Type', result.contentType);
    response.setHeader('Content-Length', String(result.sizeBytes));
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    response.status(HttpStatus.OK);

    await this.pipeStream(result.stream, response);
  }

  @Get(':publicId/thumbnail')
  @ApiOperation({
    summary: 'Get the generated video thumbnail',
    description: 'Returns the JPEG thumbnail generated during processing.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 200,
    description: 'Thumbnail image',
    content: {
      'image/jpeg': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready or has no thumbnail',
    schema: ERROR_SCHEMA,
  })
  async thumbnail(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.videosService.getThumbnail(user.sub, publicId);

    response.setHeader('Content-Type', result.contentType);
    if (result.contentLength > 0) {
      response.setHeader('Content-Length', String(result.contentLength));
    }
    response.status(HttpStatus.OK);

    await this.pipeStream(result.stream, response);
  }

  @Get(':publicId')
  @ApiOperation({
    summary: 'Get video details and processing status',
    description:
      'Returns the video metadata and current lifecycle status for its owner.',
  })
  @ApiParam({ name: 'publicId', example: 'aB3dE5fG7hI9' })
  @ApiResponse({
    status: 200,
    description: 'Video details',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string', nullable: true },
        status: {
          type: 'string',
          enum: ['draft', 'processing', 'ready', 'error'],
        },
        url: { type: 'string' },
        stream_url: { type: 'string' },
        download_url: { type: 'string' },
        thumbnail_url: { type: 'string', nullable: true },
        mime_type: { type: 'string' },
        size_bytes: { type: 'integer' },
        duration_seconds: { type: 'number', nullable: true },
        width: { type: 'integer', nullable: true },
        height: { type: 'integer', nullable: true },
        metadata: { type: 'object', nullable: true },
        error_message: { type: 'string', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 403,
    description: 'Video belongs to another channel',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: ERROR_SCHEMA,
  })
  getVideo(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ) {
    return this.videosService.findByPublicIdForOwner(user.sub, publicId);
  }

  private async pipeStream(
    stream: Readable,
    response: Response,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      stream.on('error', (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Streaming error: ${message}`);
        response.destroy(error instanceof Error ? error : undefined);
        resolve();
      });
      response.on('finish', () => resolve());
      response.on('close', () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
        resolve();
      });
      stream.pipe(response);
    });
  }
}
