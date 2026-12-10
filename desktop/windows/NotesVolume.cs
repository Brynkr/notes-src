// notes-volume.exe: tells the server the Windows volume (the default output
// device's master level and mute), so the players can pause when it is turned
// right down. Started by the server (server/sysvolume.ts) only while something
// is playing; no window. Keep to C# 5 (the compiler that ships with Windows).
//
// stdout, one line each time it changes:  <level 0-1> <muted 0|1>   e.g. "0.42 0"
// Closing stdin (the server stopped watching) ends it.

using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorCom { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    void EnumAudioEndpoints_Unused();
    IMMDevice GetDefaultAudioEndpoint(int dataFlow, int role);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    [return: MarshalAs(UnmanagedType.IUnknown)]
    object Activate(ref Guid iid, int clsCtx, IntPtr activationParams);
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume
{
    void RegisterControlChangeNotify_Unused();
    void UnregisterControlChangeNotify_Unused();
    void GetChannelCount_Unused();
    void SetMasterVolumeLevel_Unused();
    void SetMasterVolumeLevelScalar_Unused();
    void GetMasterVolumeLevel_Unused();
    float GetMasterVolumeLevelScalar();
    void SetChannelVolumeLevel_Unused();
    void SetChannelVolumeLevelScalar_Unused();
    void GetChannelVolumeLevel_Unused();
    void GetChannelVolumeLevelScalar_Unused();
    void SetMute_Unused();
    [return: MarshalAs(UnmanagedType.Bool)]
    bool GetMute();
}

static class NotesVolume
{
    const int eRender = 0, eMultimedia = 1, CLSCTX_ALL = 23;

    [MTAThread]
    static int Main()
    {
        var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        // The server closing stdin (or going away) ends this.
        var reader = new Thread(() =>
        {
            try { Console.OpenStandardInput().CopyTo(Stream.Null); } catch { }
            Environment.Exit(0);
        });
        reader.IsBackground = true;
        reader.Start();

        IMMDeviceEnumerator devices = null;
        IAudioEndpointVolume volume = null;
        string last = null;
        int tick = 0;
        while (true)
        {
            try
            {
                // The default output can change (headphones plugged in): look it up again every 2 s.
                if (volume == null || tick % 8 == 0)
                {
                    if (volume != null) Marshal.ReleaseComObject(volume);
                    volume = null;
                    if (devices == null) devices = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
                    IMMDevice device = devices.GetDefaultAudioEndpoint(eRender, eMultimedia);
                    Guid iid = typeof(IAudioEndpointVolume).GUID;
                    volume = (IAudioEndpointVolume)device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero);
                    Marshal.ReleaseComObject(device);
                }
                float level = volume.GetMasterVolumeLevelScalar();
                bool muted = volume.GetMute();
                string line = level.ToString("0.###", CultureInfo.InvariantCulture) + (muted ? " 1" : " 0");
                if (line != last)
                {
                    output.WriteLine(line);
                    output.Flush();
                    last = line;
                }
            }
            catch (IOException)
            {
                return 0; // stdout closed: the server has gone
            }
            catch
            {
                // No output device right now (none plugged in, or the audio service restarting): try again.
                if (volume != null) { try { Marshal.ReleaseComObject(volume); } catch { } }
                volume = null;
            }
            tick++;
            Thread.Sleep(250);
        }
    }
}
