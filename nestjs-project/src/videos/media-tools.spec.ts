import { generateThumbnail, probeVideo } from './media-tools';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));

import { execFile } from 'node:child_process';

const execFileMock = execFile as unknown as jest.Mock;

function mockExecSuccess(stdout = ''): void {
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (
        err: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void,
    ) => {
      callback(null, { stdout, stderr: '' });
    },
  );
}

function mockExecError(error: Error): void {
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (
        err: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void,
    ) => {
      callback(error);
    },
  );
}

const PROBE_OUTPUT = {
  format: {
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration: '1.200000',
    bit_rate: '500000',
    size: '2956',
    nb_streams: 2,
  },
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 64,
      height: 64,
      avg_frame_rate: '10/1',
      r_frame_rate: '10/1',
      bit_rate: '400000',
    },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
};

describe('media-tools', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  describe('probeVideo', () => {
    it('parses duration, dimensions, codecs and metadata from ffprobe JSON', async () => {
      mockExecSuccess(JSON.stringify(PROBE_OUTPUT));

      const result = await probeVideo('/tmp/video');

      expect(execFileMock.mock.calls[0][0]).toBe('ffprobe');
      expect(execFileMock.mock.calls[0][1]).toEqual(
        expect.arrayContaining([
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          '/tmp/video',
        ]),
      );
      expect(result).toEqual({
        durationSeconds: 1.2,
        width: 64,
        height: 64,
        metadata: {
          format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
          bit_rate: 500000,
          size: 2956,
          nb_streams: 2,
          video_codec: 'h264',
          video_bit_rate: 400000,
          frame_rate: '10/1',
          has_audio: true,
          audio_codec: 'aac',
        },
      });
    });

    it('falls back to the video stream duration when format duration is missing', async () => {
      mockExecSuccess(
        JSON.stringify({
          format: { format_name: 'webm' },
          streams: [
            {
              codec_type: 'video',
              codec_name: 'vp9',
              width: 320,
              height: 240,
              duration: '2.5',
            },
          ],
        }),
      );

      const result = await probeVideo('/tmp/video');

      expect(result.durationSeconds).toBe(2.5);
      expect(result.width).toBe(320);
      expect(result.height).toBe(240);
      expect(result.metadata.has_audio).toBe(false);
    });

    it('throws when ffprobe fails', async () => {
      mockExecError(new Error('invalid data found'));

      await expect(probeVideo('/tmp/corrupt')).rejects.toThrow(
        'ffprobe failed: invalid data found',
      );
    });

    it('throws when ffprobe output is not valid JSON', async () => {
      mockExecSuccess('not json');

      await expect(probeVideo('/tmp/video')).rejects.toThrow(
        'ffprobe returned invalid JSON',
      );
    });
  });

  describe('generateThumbnail', () => {
    it('invokes ffmpeg with a safe seek timestamp and frame extraction args', async () => {
      mockExecSuccess();

      await generateThumbnail('/tmp/video', '/tmp/thumb.jpg', 10);

      expect(execFileMock.mock.calls[0][0]).toBe('ffmpeg');
      expect(execFileMock.mock.calls[0][1]).toEqual([
        '-y',
        '-v',
        'error',
        '-ss',
        '1.000',
        '-i',
        '/tmp/video',
        '-frames:v',
        '1',
        '-vf',
        "scale='min(640,iw)':-2",
        '-q:v',
        '2',
        '/tmp/thumb.jpg',
      ]);
    });

    it('omits seek for unknown or zero durations', async () => {
      mockExecSuccess();

      await generateThumbnail('/tmp/video', '/tmp/thumb.jpg', null);

      expect(execFileMock.mock.calls[0][1]).not.toContain('-ss');
    });

    it('uses ten percent of short durations for seek', async () => {
      mockExecSuccess();

      await generateThumbnail('/tmp/video', '/tmp/thumb.jpg', 0.8);

      const args = execFileMock.mock.calls[0][1] as string[];
      expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 2)).toEqual([
        '-ss',
        '0.080',
      ]);
    });

    it('throws when ffmpeg fails', async () => {
      mockExecError(new Error('no frame'));

      await expect(
        generateThumbnail('/tmp/corrupt', '/tmp/thumb.jpg', 1),
      ).rejects.toThrow('ffmpeg thumbnail generation failed: no frame');
    });
  });
});
