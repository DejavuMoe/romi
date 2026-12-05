import type { CSSProperties } from "react"
import {
  Activity, ArrowDown, ArrowDownUp, ArrowLeft, ArrowUp, ArrowUpRight, Bell, Calendar, Check, ChevronDown,
  ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Clock, Copy, Cpu, Database, Download, Eye, EyeOff, FileArchive, Globe,
  HardDrive, History, Info, KeyRound, Keyboard, Laptop, LayoutGrid, List, LoaderCircle, Lock, LogOut, MapPin,
  MemoryStick, Menu, Monitor, Moon, Network, Pencil, Play, Plus, Radar, RefreshCw, Search, Send, Server, Settings,
  Shield, SlidersHorizontal, SquareTerminal, Sun, Sunrise, Sunset, Tag, Ticket, Timer, Trash2, TriangleAlert, Upload,
  Wallet, Webhook, WifiOff, Wrench, X, type LucideIcon,
} from "lucide-react"

import { cx } from "../../lib/hooks"

// The interface's whole icon set, by the Lucide names the design uses.
const ICONS = {
  activity: Activity, "arrow-down": ArrowDown, "arrow-down-up": ArrowDownUp, "arrow-left": ArrowLeft,
  "arrow-up": ArrowUp, "arrow-up-right": ArrowUpRight, bell: Bell, calendar: Calendar, check: Check,
  "chevron-down": ChevronDown, "chevron-left": ChevronLeft, "chevron-right": ChevronRight, "circle-alert": CircleAlert,
  "circle-check": CircleCheck, clock: Clock, copy: Copy, cpu: Cpu, database: Database, download: Download, eye: Eye,
  "eye-off": EyeOff, "file-archive": FileArchive, globe: Globe, "hard-drive": HardDrive, history: History, info: Info,
  "key-round": KeyRound, keyboard: Keyboard, laptop: Laptop, "layout-grid": LayoutGrid, list: List,
  "loader-circle": LoaderCircle, lock: Lock, "log-out": LogOut, "map-pin": MapPin, "memory-stick": MemoryStick,
  menu: Menu, monitor: Monitor, moon: Moon, network: Network, pencil: Pencil, play: Play, plus: Plus, radar: Radar,
  "refresh-cw": RefreshCw, search: Search, send: Send, server: Server, settings: Settings, shield: Shield,
  "sliders-horizontal": SlidersHorizontal, "square-terminal": SquareTerminal, sun: Sun, sunrise: Sunrise,
  sunset: Sunset, tag: Tag, ticket: Ticket, timer: Timer, "trash-2": Trash2, "triangle-alert": TriangleAlert,
  upload: Upload, wallet: Wallet, webhook: Webhook, "wifi-off": WifiOff, wrench: Wrench, x: X,
} satisfies Record<string, LucideIcon>

export type IconName = keyof typeof ICONS

export function Icon({ name, size = 16, className, style }: { name: IconName; size?: number; className?: string; style?: CSSProperties }) {
  const Glyph = ICONS[name]
  return <Glyph className={cx("icon", className)} size={size} strokeWidth={2} aria-hidden="true" focusable="false" style={style} />
}
