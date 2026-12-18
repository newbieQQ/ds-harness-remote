import { Moon, Sun } from 'lucide-react'
import { IconButton } from '@astryxdesign/core/IconButton'
import { useColorTheme } from './theme'

export function ThemeToggle({ className = '' }: { className?: string }) {
  const { colorTheme, toggleColorTheme } = useColorTheme()
  const nextTheme = colorTheme === 'light' ? 'dark' : 'light'
  const label = nextTheme === 'dark' ? '切换到深色模式' : '切换到浅色模式'
  const Glyph = nextTheme === 'dark' ? Moon : Sun
  return (
    <IconButton
      className={className}
      label={label}
      icon={<Glyph size={18} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
      variant="ghost"
      size="md"
      tooltip={label}
      onClick={toggleColorTheme}
    />
  )
}
